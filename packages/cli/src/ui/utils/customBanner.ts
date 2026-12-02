/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 起動時ヘッダーに表示するバナー（ASCII アート・タイトル・サブタイトル）の
// ユーザーカスタマイズ設定（settings.json の ui.customAsciiArt / ui.customBannerTitle /
// ui.customBannerSubtitle）を読み込み、安全に表示できる形へ無害化（sanitize）する。
// - resolveCustomBanner(): packages/cli/src/ui/components/AppHeader.tsx と
//   packages/cli/src/ui/opentui/opentui-header.tsx から呼ばれ、設定 → ResolvedBanner に変換する
// - pickAsciiArtTier(): packages/cli/src/ui/components/Header.tsx などから呼ばれ、
//   端末幅に収まる大/小どちらのアートを使うか決める
// 設計方針: 設定の誤りでは決して CLI を落とさない（ソフトフェイル）。ファイル読み込みは
// FIFO・シンボリックリンク差し替え（TOCTOU）・巨大ファイルを防ぎ、端末制御シーケンスを除去して
// 端末インジェクション（エスケープシーケンスによる画面改ざん等）を防ぐ。

import * as fs from 'node:fs';
import * as path from 'node:path';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import {
  stripTerminalControlSequences,
  TERMINAL_OSC_REGEX,
  TERMINAL_CSI_REGEX,
  TERMINAL_SHIFT_DCS_REGEX,
} from '@qwen-code/qwen-code-core/utils/terminalSafe.js';
import type { LoadedSettings, SettingsFile } from '../../config/settings.js';
import type {
  AsciiArtSource,
  CustomAsciiArtSetting,
} from '../../config/settingsSchema.js';
import { getCachedStringWidth, toCodePoints } from './textUtils.js';

const debugLogger = createDebugLogger('BANNER');

/** Hard cap on the size of an ASCII-art file the resolver will read. （読み込む ASCII アートファイルのサイズ上限） */
const MAX_FILE_BYTES = 64 * 1024;
/** Hard cap on the number of lines kept after sanitization. （無害化後に残す行数の上限） */
const MAX_ART_LINES = 200;
/** Hard cap on the visual width (columns) kept per line after sanitization. （無害化後に 1 行あたり残す表示幅（桁数）の上限） */
const MAX_ART_COLS = 200;
/** Hard cap on title length after sanitization. （無害化後のタイトル長の上限） */
const MAX_TITLE_LENGTH = 80;
/**
 * Hard cap on subtitle length after sanitization. Larger than the title cap
 * because the subtitle commonly carries a tagline / "powered by" line that
 * runs longer than the brand name itself; still bounded so a single
 * pasted paragraph can't blow out the info panel.
 *
 * 日本語
 * 無害化後のサブタイトル長の上限。サブタイトルにはブランド名より長いキャッチコピーや
 * 「powered by」行が入ることが多いため、タイトルの上限より大きくしている。それでも上限を
 * 設けているのは、段落を丸ごと貼り付けられても情報パネルが崩れないようにするため。
 */
const MAX_SUBTITLE_LENGTH = 160;

// 【補足】resolveCustomBanner() の戻り値。Header コンポーネントがそのまま描画に使う。
// asciiArt.small / large は端末幅に応じて使い分ける 2 段階（tier）のアート。
// 各フィールドが undefined のときは既定（Qwen のロゴ・既定タイトル）にフォールバックする。
export interface ResolvedBanner {
  asciiArt: { small?: string; large?: string };
  title?: string;
  /**
   * Optional subtitle rendered between the title and the auth/model line.
   * Sanitized like the title (control sequences stripped, newlines folded
   * to spaces). When undefined, `<Header />` keeps the existing blank
   * spacer row for back-compat.
   *
   * 日本語
   * タイトルと認証/モデル行の間に描画される任意のサブタイトル。タイトルと同様に無害化される
   * （制御シーケンスを除去し、改行は空白に畳み込む）。undefined のときは後方互換のため
   * `<Header />` が従来どおり空行を 1 行置く。
   */
  subtitle?: string;
}

/**
 * Per-resolver-call memo so the same source isn't read or sanitized twice
 * when the user sets `customAsciiArt` to a single value (which becomes both
 * the small and large tier).
 *
 * 日本語
 * resolver 呼び出し 1 回ごとのメモ。ユーザーが `customAsciiArt` に単一の値を設定した場合
 * （small と large の両方になる）に、同じソースを 2 回読み込んだり無害化したりしないようにする。
 * 【補足】値を `{ value }` で包むのは、「計算した結果 undefined だった」ことと「未計算」を
 * Map.get() の戻り値で区別するため（undefined を直接入れると区別できない）。
 */
type CacheEntry = { value: string | undefined };

/**
 * Resolve the user's banner customization into the shape `<Header />`
 * expects. Soft-fails on every error path: any malformed input, missing
 * file, oversized file, or sanitization rejection logs a `[BANNER]` warn
 * and falls back to the locked default for that field. The CLI must never
 * crash on a banner config error.
 *
 * 日本語
 * ユーザーのバナーカスタマイズ設定を `<Header />` が期待する形に解決する。すべてのエラー経路で
 * ソフトフェイルする: 不正な入力、ファイルが無い、ファイルが大きすぎる、無害化で拒否された、の
 * いずれでも `[BANNER]` の警告ログを出し、そのフィールドは固定の既定値にフォールバックする。
 * バナー設定の誤りで CLI がクラッシュしてはならない。
 * 【補足】処理の流れ:
 * 1. タイトル・サブタイトルはマージ済み設定（settings.merged）から取り、単一行として無害化
 * 2. ASCII アートは設定スコープ（system / workspace / user / systemDefaults）ごとに走査して
 *    small / large それぞれの採用元を決める（collectScopedTiers）
 * 3. 各 tier を文字列またはファイルから読み込み、無害化する（resolveTier）
 */
export function resolveCustomBanner(settings: LoadedSettings): ResolvedBanner {
  const ui = settings.merged.ui;
  const cache = new Map<string, CacheEntry>();

  const title = sanitizeTitle(ui?.customBannerTitle);
  const subtitle = sanitizeSubtitle(ui?.customBannerSubtitle);

  // Tiers are resolved per-scope so each `{path}` resolves against the file
  // it was declared in — not the merged view, which would hide which scope
  // contributed the inner `small` / `large` keys after deep-merge.
  //
  // 日本語
  // tier はスコープごとに解決する。こうすると各 `{path}` は、それを宣言した設定ファイルを基準に
  // 解決される。マージ済みビューを使うと、ディープマージ後には内側の `small` / `large` キーが
  // どのスコープ由来か分からなくなってしまう。
  const scoped = collectScopedTiers(settings);

  // 【補足】`scoped.small && resolveTier(...)` は、scoped.small が undefined ならそのまま undefined、
  // あればアートを解決した結果を返す短絡評価の書き方。
  return {
    asciiArt: {
      small:
        scoped.small &&
        resolveTier(scoped.small.source, scoped.small.dir, cache),
      large:
        scoped.large &&
        resolveTier(scoped.large.source, scoped.large.dir, cache),
    },
    title,
    subtitle,
  };
}

// 【補足】アートのソース（インライン文字列 or `{ path }`）と、それを宣言した設定ファイルの
// ディレクトリ（相対パス解決の基準）の組。
interface ScopedSource {
  source: AsciiArtSource;
  dir: string;
}

/**
 * Walk settings scopes in merge-precedence order (highest first) and pick,
 * for each tier, the first scope that defines it. Each tier carries its
 * scope's directory so relative `{path}` entries resolve against the file
 * that declared them.
 *
 * Workspace settings are skipped entirely when `settings.isTrusted` is
 * false. The standard `settings.merged` view already drops untrusted
 * workspace data; this resolver bypasses that view (it needs per-scope
 * file paths to resolve relative `{path}` entries), so the trust check
 * has to be re-applied here. Without it, an untrusted checkout could
 * influence startup rendering and trigger local file reads through a
 * `{path}` entry before the user has opted in.
 *
 * 日本語
 * 設定スコープをマージ優先順位（高い順）にたどり、tier ごとに最初にそれを定義しているスコープを
 * 採用する。各 tier はそのスコープのディレクトリを持ち回り、相対 `{path}` を宣言元ファイル基準で
 * 解決できるようにする。
 *
 * `settings.isTrusted` が false のときはワークスペース設定を丸ごと飛ばす。通常の `settings.merged`
 * ビューは信頼されていないワークスペースのデータを既に除外しているが、この resolver は
 * （相対 `{path}` を解決するためにスコープごとのファイルパスが必要なので）そのビューを経由しない。
 * そのため信頼チェックをここで改めて適用する必要がある。これが無いと、信頼されていないチェックアウト
 * （クローンしたリポジトリ）が、ユーザーの同意前に起動時の表示に影響したり、`{path}` 経由で
 * ローカルファイルを読ませたりできてしまう。
 * 【補足】セキュリティ上重要な箇所（フォルダ信頼 = trusted folders 機能との整合）。
 */
function collectScopedTiers(settings: LoadedSettings): {
  small?: ScopedSource;
  large?: ScopedSource;
} {
  // 【補足】`...(条件 ? [x] : [])` は条件付きで配列要素を 1 つ差し込むスプレッド構文の定型句。
  const order: SettingsFile[] = [
    settings.system,
    ...(settings.isTrusted ? [settings.workspace] : []),
    settings.user,
    settings.systemDefaults,
  ];
  let small: ScopedSource | undefined;
  let large: ScopedSource | undefined;
  for (const file of order) {
    if (small && large) break;
    const raw = file.settings.ui?.customAsciiArt;
    if (raw === undefined || raw === null) continue;
    const tiers = normalizeTiers(raw);
    if (!tiers) continue;
    // `dir` is only meaningful for `{path}` entries (relative paths
    // resolve against the file that declared them). Inline-string tiers
    // don't need it, so a scope with no associated file path (e.g.
    // `systemDefaults`, future SDK-injected scopes) can still contribute
    // string art. When a `{path}` lands in a path-less scope we soft-fail
    // that tier specifically and log a `[BANNER]` warn — dropping the
    // entire scope was unnecessary coupling.
    //
    // 日本語
    // `dir` は `{path}` エントリにだけ意味がある（相対パスは宣言元ファイル基準で解決する）。
    // インライン文字列の tier には不要なので、ファイルパスを持たないスコープ（`systemDefaults` や
    // 将来 SDK が注入するスコープなど）でも文字列のアートは提供できる。パスを持たないスコープに
    // `{path}` があった場合は、その tier だけをソフトフェイルさせて `[BANNER]` 警告を出す。
    // スコープ全体を捨てるのは不要な結合だった。
    const dir = file.path ? path.dirname(file.path) : '';
    const considerTier = (
      tier: AsciiArtSource | undefined,
      label: 'small' | 'large',
    ): ScopedSource | undefined => {
      if (tier === undefined) return undefined;
      const isPathSource = typeof tier === 'object';
      if (isPathSource && !dir) {
        debugLogger.warn(
          `Ignoring ui.customAsciiArt.${label}: {path} entry has no owning settings file directory to resolve against.`,
        );
        return undefined;
      }
      return { source: tier, dir };
    };
    if (!small) {
      const next = considerTier(tiers.small, 'small');
      if (next) small = next;
    }
    if (!large) {
      const next = considerTier(tiers.large, 'large');
      if (next) large = next;
    }
  }
  return { small, large };
}

// 【補足】設定値の 3 つの書き方（文字列 / `{path}` / `{small, large}`）を small・large の 2 tier に
// 正規化した形。
interface NormalizedTiers {
  small?: AsciiArtSource;
  large?: AsciiArtSource;
}

// 【補足】ui.customAsciiArt の値を NormalizedTiers に正規化する。
// - 文字列 → small・large 両方に同じ文字列
// - `{ path }` → small・large 両方に同じパス指定
// - `{ small, large }` → それぞれを validateSource() で検証
// - それ以外（数値・path と small/large の混在など）→ 警告して undefined
// settings.json は JSON.parse されただけで型が保証されないため、実行時にも形を検査している。
function normalizeTiers(
  value: CustomAsciiArtSetting,
): NormalizedTiers | undefined {
  if (typeof value === 'string') {
    return { small: value, large: value };
  }
  if (!value || typeof value !== 'object') {
    debugLogger.warn(
      'Ignoring ui.customAsciiArt: expected a string, {path}, or {small,large} object.',
    );
    return undefined;
  }

  // Mirror the JSON schema's mutually-exclusive object branches: an object
  // with `path` cannot also carry `small` / `large`, and vice versa. The
  // schema rejects this shape in VS Code; without the same check at
  // runtime, JSON parsed at startup would silently let `path` win and
  // drop the tier keys (or vice versa).
  //
  // 日本語
  // JSON スキーマの相互排他なオブジェクト分岐を実行時にも再現する: `path` を持つオブジェクトは
  // `small` / `large` を併せ持てず、その逆も同様。VS Code ではスキーマがこの形を拒否するが、
  // 実行時に同じチェックをしないと、起動時にパースされた JSON では黙って `path` が優先され
  // tier キーが捨てられる（あるいはその逆になる）。
  // 【補足】`'path' in value` は JS の in 演算子で、オブジェクトがそのプロパティを持つかを調べる。
  const hasPath = 'path' in value && typeof value.path === 'string';
  const hasTierKeys = 'small' in value || 'large' in value;
  if (hasPath && hasTierKeys) {
    debugLogger.warn(
      'Ignoring ui.customAsciiArt: object combines `path` with `small` / `large`. Use one shape or the other.',
    );
    return undefined;
  }

  if (hasPath) {
    return { small: value, large: value };
  }

  if (hasTierKeys) {
    const tiered = value as {
      small?: unknown;
      large?: unknown;
    };
    return {
      small: validateSource(tiered.small),
      large: validateSource(tiered.large),
    };
  }

  debugLogger.warn(
    'Ignoring ui.customAsciiArt: expected a string, {path}, or {small,large} object.',
  );
  return undefined;
}

// 【補足】tier 1 つ分の値を検証する。`unknown` 型（何が入っているか不明な値。any と違い、
// 型を絞り込むまでプロパティにアクセスできない）を受け取り、typeof / in による型ガードで
// 文字列か `{ path: string }` かを判定する。不正なら警告して undefined。
function validateSource(source: unknown): AsciiArtSource | undefined {
  if (source === undefined || source === null) return undefined;
  if (typeof source === 'string') return source;
  if (
    typeof source === 'object' &&
    'path' in source &&
    typeof (source as { path: unknown }).path === 'string'
  ) {
    return { path: (source as { path: string }).path };
  }
  debugLogger.warn(
    'Ignoring ui.customAsciiArt tier: expected a string or {path} object.',
  );
  return undefined;
}

// 【補足】tier 1 つ分のソースを最終的なアート文字列に解決する。
// - インライン文字列: 空白だけなら undefined、そうでなければ無害化
// - `{ path }`: 絶対パスでなければ宣言元ディレクトリ（ownerDir）基準で解決し、ファイルを読んで無害化
// いずれも memo() 経由で、同じキー（inline:… / path:…）の 2 回目以降はキャッシュを返す。
function resolveTier(
  source: AsciiArtSource | undefined,
  ownerDir: string,
  cache: Map<string, CacheEntry>,
): string | undefined {
  if (source === undefined) return undefined;

  if (typeof source === 'string') {
    const trimmed = source.trim();
    if (!trimmed) return undefined;
    const key = `inline:${source}`;
    return memo(cache, key, () => sanitizeArt(source));
  }

  const resolvedPath = path.isAbsolute(source.path)
    ? source.path
    : path.resolve(ownerDir, source.path);

  return memo(cache, `path:${resolvedPath}`, () => {
    const raw = readArtFile(resolvedPath);
    if (raw === undefined) return undefined;
    return sanitizeArt(raw);
  });
}

// 【補足】単純なメモ化ヘルパー。キャッシュにあればその値（undefined の場合も含む）を返し、
// 無ければ compute() を実行して結果を保存する。
function memo(
  cache: Map<string, CacheEntry>,
  key: string,
  compute: () => string | undefined,
): string | undefined {
  const hit = cache.get(key);
  if (hit) return hit.value;
  const value = compute();
  cache.set(key, { value });
  return value;
}

// 【補足】ASCII アートファイルを安全に読み込む。手順:
// 1. lstat で「通常ファイル」かを確認（FIFO・ソケット・デバイス・シンボリックリンクを拒否）
// 2. O_NOFOLLOW 付きで open（POSIX のみ）し、fstat で再確認（TOCTOU 対策）
// 3. 先頭 MAX_FILE_BYTES（64 KiB）だけを読む（超過時は警告して切り詰め）
// 失敗はすべて警告ログ + undefined。finally でファイルディスクリプタ（fd）を必ず閉じる。
// 同期 API（*Sync）なのは、起動時のヘッダー描画で 1 回だけ呼ばれる小さな読み込みだからと思われる【推測】。
function readArtFile(absolutePath: string): string | undefined {
  let fd: number | undefined;
  try {
    // Step 1: refuse non-regular files BEFORE opening. On POSIX, opening a
    // FIFO / named pipe read-only blocks until a writer connects — which
    // means a misconfigured `customAsciiArt: { "path": "/tmp/some-fifo" }`
    // would hang CLI startup forever. `O_NOFOLLOW` does not help here; it
    // refuses symlinks at the final path component, not FIFOs / sockets /
    // devices. `lstatSync` (rather than `statSync`) also covers the
    // "configured path is itself a symlink" case so we soft-fail before
    // opening.
    //
    // 日本語
    // 手順 1: open する「前」に通常ファイル以外を拒否する。POSIX では FIFO（名前付きパイプ）を
    // 読み取り専用で open すると、書き込み側が接続するまでブロックする。つまり
    // `customAsciiArt: { "path": "/tmp/some-fifo" }` のような誤設定があると CLI の起動が永久に
    // 止まってしまう。`O_NOFOLLOW` はここでは役に立たない（パスの最後の要素がシンボリックリンク
    // なら拒否するだけで、FIFO・ソケット・デバイスは拒否しない）。`statSync` ではなく `lstatSync` を
    // 使うことで、「設定されたパス自体がシンボリックリンク」の場合も open 前にソフトフェイルできる。
    let preOpenStat: fs.Stats;
    try {
      preOpenStat = fs.lstatSync(absolutePath);
    } catch (err) {
      debugLogger.warn(
        `Failed to stat ui.customAsciiArt at ${absolutePath}: ${(err as Error).message}`,
      );
      return undefined;
    }
    if (!preOpenStat.isFile()) {
      debugLogger.warn(
        `Ignoring ui.customAsciiArt: ${absolutePath} is not a regular file.`,
      );
      return undefined;
    }

    // Step 2: open with O_NOFOLLOW (POSIX only) so a TOCTOU symlink swap
    // between the lstat above and this open also soft-fails. Windows has
    // no equivalent constant, so it falls back to a plain read.
    //
    // 日本語
    // 手順 2: O_NOFOLLOW（POSIX のみ）付きで open し、上の lstat とこの open の間に
    // シンボリックリンクへ差し替えられる TOCTOU（time-of-check to time-of-use、検査と使用の
    // 間の競合）攻撃もソフトフェイルさせる。Windows には相当する定数が無いので通常の読み込みになる。
    const flags =
      typeof fs.constants.O_NOFOLLOW === 'number'
        ? fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW
        : fs.constants.O_RDONLY;
    fd = fs.openSync(absolutePath, flags);
    // Re-check via fstat on the FD: if anything changed between lstat and
    // open, refuse rather than reading whatever the FD now points at.
    //
    // 日本語
    // FD に対して fstat で再確認する: lstat と open の間に何かが変わっていたら、FD が今指している
    // 何かを読むのではなく拒否する。
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      debugLogger.warn(
        `Ignoring ui.customAsciiArt: ${absolutePath} is not a regular file.`,
      );
      return undefined;
    }
    const size = Math.min(stat.size, MAX_FILE_BYTES);
    const buffer = Buffer.alloc(size);
    fs.readSync(fd, buffer, 0, size, 0);
    if (stat.size > MAX_FILE_BYTES) {
      debugLogger.warn(
        `Truncated ui.customAsciiArt at ${absolutePath}: file is ${stat.size} bytes, capped at ${MAX_FILE_BYTES}.`,
      );
    }
    return buffer.toString('utf8');
  } catch (err) {
    debugLogger.warn(
      `Failed to read ui.customAsciiArt at ${absolutePath}: ${(err as Error).message}`,
    );
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
        // 無視する（close の失敗は読み込み結果に影響しないため）
      }
    }
  }
}

/**
 * Banner-specific sanitizer. Re-uses the OSC / CSI / SS2 / SS3 patterns
 * exported from `stripTerminalControlSequences` (in
 * `@qwen-code/qwen-code-core`) so the regexes are authored once, but
 * preserves `\n` and `\t` — multi-line / tab-aligned ASCII art needs
 * those, while the shared core helper strips them. The fallback range
 * here matches the core helper's C0/C1/DEL strip but carves out
 * `\t` (0x09) and `\n` (0x0a) so they survive into the rendered art.
 *
 * 日本語
 * バナー専用の無害化処理。正規表現を 1 か所で管理するため、`@qwen-code/qwen-code-core` の
 * `stripTerminalControlSequences` 用に公開されている OSC / CSI / SS2 / SS3 パターンを再利用する。
 * ただし `\n` と `\t` は残す（複数行・タブ揃えの ASCII アートに必要だが、core の共通ヘルパーは
 * これらも除去してしまう）。最後のフォールバック範囲は core ヘルパーの C0/C1/DEL 除去と同じだが、
 * `\t`（0x09）と `\n`（0x0a）だけはくり抜いて、描画されるアートに残るようにしている。
 * 【補足】処理の流れ: 改行コード統一 → 制御シーケンスを空白に置換 → 行数上限 → タブ展開・行末空白除去
 * → 表示幅上限 → 末尾の空行除去 → 切り詰めがあれば警告。
 */
function sanitizeArt(input: string): string {
  // Normalize CRLF / CR to LF so the column cap is computed against the
  // same line boundaries the renderer will see.
  // CRLF / CR を LF に正規化し、桁数上限をレンダラーが見るのと同じ行区切りで計算できるようにする。
  let s = input.replace(/\r\n?/g, '\n');
  s = s
    .replace(TERMINAL_OSC_REGEX, ' ')
    .replace(TERMINAL_CSI_REGEX, ' ')
    .replace(TERMINAL_SHIFT_DCS_REGEX, ' ');
  // Remaining C0 controls + DEL + C1 controls (0x80-0x9f, e.g. single-byte
  // CSI 0x9b) → space. Keep \n (0x0a) and \t (0x09) so multi-line ASCII art
  // and tab-aligned art survive.
  // 残りの C0 制御文字 + DEL + C1 制御文字（0x80-0x9f。例: 1 バイトの CSI 0x9b）を空白に置換する。
  // \n（0x0a）と \t（0x09）は残し、複数行の ASCII アートやタブ揃えのアートを保つ。
  // eslint-disable-next-line no-control-regex
  s = s.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, ' ');

  const rawLines = s.split('\n');
  const truncatedRows = rawLines.length > MAX_ART_LINES;
  const limitedLines = truncatedRows
    ? rawLines.slice(0, MAX_ART_LINES)
    : rawLines;

  let truncatedCols = false;
  const cappedLines = limitedLines.map((line) => {
    // Replace tabs with two spaces so the column count is meaningful and
    // doesn't expand differently per terminal.
    // タブを空白 2 つに置換し、桁数が意味を持ち、端末ごとに展開幅が変わらないようにする。
    const detabbed = line.replace(/\t/g, '  ');
    const trimmed = detabbed.replace(/\s+$/u, '');
    // Cap by *visual* width (terminal cells), not UTF-16 length: 200 CJK
    // fullwidth characters render as ~400 cells, and a `.length` slice
    // could split a fullwidth code point or surrogate pair down the
    // middle. We walk code points until adding the next one would push
    // the cell width past the cap.
    //
    // 日本語
    // UTF-16 の長さではなく「見た目の幅」（端末のセル数）で上限をかける。CJK の全角文字 200 個は
    // 約 400 セルで描画されるし、`.length` で slice すると全角のコードポイントやサロゲートペアを
    // 途中で分断しかねない。そこでコードポイント単位で走査し、次の 1 文字を足すとセル幅が上限を
    // 超える時点で止める。
    // 【補足】JS の文字列は UTF-16 なので、絵文字などは 2 単位（サロゲートペア）になる。
    // toCodePoints() は文字列をコードポイント（Unicode の 1 文字）単位の配列に分解する。
    if (getCachedStringWidth(trimmed) <= MAX_ART_COLS) {
      return trimmed;
    }
    truncatedCols = true;
    const codePoints = toCodePoints(trimmed);
    let kept = '';
    for (const cp of codePoints) {
      if (getCachedStringWidth(kept + cp) > MAX_ART_COLS) break;
      kept += cp;
    }
    return kept;
  });

  // Drop trailing empty lines so width measurement isn't skewed by a
  // hanging blank row.
  // 末尾の空行を取り除き、ぶら下がった空行で幅の計測が歪まないようにする。
  while (cappedLines.length > 0 && cappedLines[cappedLines.length - 1] === '') {
    cappedLines.pop();
  }

  if (cappedLines.length === 0) return '';

  if (truncatedRows) {
    debugLogger.warn(`Truncated ui.customAsciiArt to ${MAX_ART_LINES} lines.`);
  }
  if (truncatedCols) {
    debugLogger.warn(
      `Truncated ui.customAsciiArt to ${MAX_ART_COLS} columns per line.`,
    );
  }

  return cappedLines.join('\n');
}

// 【補足】タイトル / サブタイトルは単一行用の共通処理 sanitizeSingleLine() に上限長と
// 警告ログ用のフィールド名を渡すだけの薄いラッパー。
function sanitizeTitle(raw: unknown): string | undefined {
  return sanitizeSingleLine(raw, MAX_TITLE_LENGTH, 'ui.customBannerTitle');
}

function sanitizeSubtitle(raw: unknown): string | undefined {
  return sanitizeSingleLine(
    raw,
    MAX_SUBTITLE_LENGTH,
    'ui.customBannerSubtitle',
  );
}

/**
 * Shared cleaner for any single-line info-panel string (title, subtitle).
 * Delegates the escape-sequence + C0/C1 stripping to the core
 * `stripTerminalControlSequences` helper (which already handles `\n` /
 * `\t` because single-line fields don't need them), then folds any
 * remaining whitespace into a single space and trims the ends. Returns
 * `undefined` for empty input so `<Header />` knows to fall back to its
 * default rendering.
 *
 * 日本語
 * 情報パネルに出す単一行の文字列（タイトル・サブタイトル）用の共通クリーナー。エスケープ
 * シーケンスと C0/C1 制御文字の除去は core の `stripTerminalControlSequences` ヘルパーに任せる
 * （単一行フィールドでは不要なので `\n` / `\t` もそこで処理される）。その後、残った空白類を
 * 1 つの空白に畳み込み、両端をトリムする。空になった場合は `undefined` を返し、
 * `<Header />` が既定の描画にフォールバックできるようにする。
 * 【補足】長さの上限は `.length`（UTF-16 単位）で判定・切り詰めている（アートと違い表示幅ではない）。
 */
function sanitizeSingleLine(
  raw: unknown,
  maxLength: number,
  fieldLabel: string,
): string | undefined {
  if (typeof raw !== 'string') return undefined;
  let t = stripTerminalControlSequences(raw).replace(/\s+/g, ' ').trim();
  if (!t) return undefined;
  if (t.length > maxLength) {
    debugLogger.warn(`Truncated ${fieldLabel} to ${maxLength} characters.`);
    t = t.slice(0, maxLength);
  }
  return t;
}

/**
 * Shared with `<Header />` so the renderer doesn't reinvent the same width
 * arithmetic. Tries `large` first, then `small`; returns the first tier
 * that fits in the available width, or `undefined` to signal "hide the
 * logo column entirely (fall back to the default Qwen logo or no logo)".
 *
 * 日本語
 * `<Header />` と共有し、レンダラー側で同じ幅計算を作り直さずに済むようにする。まず `large`、
 * 次に `small` を試し、利用可能な幅に収まる最初の tier を返す。どちらも収まらなければ
 * `undefined` を返し、「ロゴ列を丸ごと隠す（既定の Qwen ロゴにフォールバックするか、ロゴ無し）」
 * ことを示す。
 * 【補足】収まる条件は「アート幅 + ロゴとパネルの間隔（logoGap）+ 情報パネルの最小幅 ≦ 利用可能幅」。
 * measureWidth は呼び出し側（Ink 版 / OpenTUI 版）で幅の測り方を差し替えられるよう関数で受け取る。
 */
export function pickAsciiArtTier(
  small: string | undefined,
  large: string | undefined,
  availableWidth: number,
  logoGap: number,
  minInfoPanelWidth: number,
  measureWidth: (art: string) => number,
): string | undefined {
  for (const candidate of [large, small]) {
    if (!candidate) continue;
    const w = measureWidth(candidate);
    if (availableWidth >= w + logoGap + minInfoPanelWidth) {
      return candidate;
    }
  }
  return undefined;
}
