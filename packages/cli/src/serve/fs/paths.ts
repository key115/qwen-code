/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve` のファイルシステム境界におけるパス解決とワークスペース外への
// 脱出（path traversal / symlink escape）防止。クライアント（Web Shell、SDK、ACP 経由のツール）から
// 渡されたパス文字列を、ワークスペース内にあることが保証された正規化済み絶対パス（ResolvedPath）に
// 変換する。セキュリティ上もっとも重要なモジュールの 1 つ。
// - 主な利用元: serve/fs/workspace-file-system.ts（各ファイル操作の入口で resolveWithinWorkspace）、
//   serve/fs/index.ts 経由で routes/workspace-file-read.ts・workspace-file-write.ts など。
// - 防御の層: (1) Windows 特有の危険なパス表記の検出 → (2) 文字列上の包含チェック →
//   (3) realpath によるシンボリックリンク解決後の包含チェック →
//   (4) 存在しないパス（書き込み先）では祖先ディレクトリやリンク連鎖を自前でたどって検証。

import { promises as fsp } from 'node:fs';
import * as path from 'node:path';
import { isWithinRoot } from '@qwen-code/qwen-code-core';
import { FsError, type FsErrorKind } from './errors.js';

// `canonicalizeWorkspace` and `MAX_WORKSPACE_PATH_LENGTH` lifted to
// `@qwen-code/acp-bridge` in #4175 PR 22b — the bridge package owns the
// cross-module workspace-canonicalization contract directly. Imported
// here for the local `canonicalizeBoundWorkspaceCached` fast-path AND
// re-exported so callers like `config.ts` / `settings.ts` /
// `sandbox.ts` and the file-system service keep importing from
// `./serve/fs/paths.js` without churn.
//
// 日本語
// `canonicalizeWorkspace` と `MAX_WORKSPACE_PATH_LENGTH` は #4175 PR 22b で `@qwen-code/acp-bridge` に
// 移された。ワークスペースの正規化に関するモジュール横断の約束事は bridge パッケージが直接持つ。
// ここでは、ローカルの高速化用 `canonicalizeBoundWorkspaceCached` のために import しつつ、
// `config.ts` / `settings.ts` / `sandbox.ts` やファイルシステムサービスといった呼び出し元が
// 変更なしに `./serve/fs/paths.js` から import し続けられるよう再エクスポートもしている。
import {
  canonicalizeWorkspace,
  canonicalizeWorkspaces,
  MAX_WORKSPACE_PATH_LENGTH,
} from '@qwen-code/acp-bridge/workspacePaths';
export {
  canonicalizeWorkspace,
  canonicalizeWorkspaces,
  MAX_WORKSPACE_PATH_LENGTH,
};

/**
 * Branded absolute path that has passed the workspace boundary check.
 * The runtime value is just a string; the brand is a compile-time
 * marker that prevents PR 19/20 routes from accidentally bypassing
 * `resolveWithinWorkspace` and reading user-supplied input straight
 * to disk. Construct one only via `resolveWithinWorkspace`.
 *
 * 日本語
 * ワークスペース境界チェックを通過した絶対パスを表すブランド型（branded type）。実行時の値は
 * ただの文字列で、ブランドはコンパイル時の目印にすぎない。これにより PR 19/20 のルートが
 * `resolveWithinWorkspace` をうっかり迂回し、ユーザー入力をそのままディスクに読みに行くことを防ぐ。
 * 生成は必ず `resolveWithinWorkspace` 経由で行うこと。
 * 【補足】`string & { __brand: ... }` は交差型による「名目的型付け」の擬似実装。TypeScript は構造的
 * 型付けなので、普通の string をそのまま ResolvedPath として渡すとコンパイルエラーになる。
 * Java でいえば String をラップした値オブジェクト（ResolvedPath クラス）に近い役割を、実行時コスト
 * なしで実現している。
 */
export type ResolvedPath = string & { readonly __brand: 'ResolvedPath' };

/**
 * Intent declared at boundary entry. Used by callers (and the upcoming
 * `policy.ts` module) to decide ignore/trust handling.
 * `resolveWithinWorkspace` itself uses the intent to differentiate
 * ENOENT semantics: `'write'` and `'stat'` tolerate a non-existent
 * leaf (the file is about to be created, or the caller is asking
 * "does this exist?"), other intents do not.
 *
 * `'edit'` is a distinct intent from `'write'` so the trust gate,
 * audit payload, and exhaustiveness checks can reason about
 * partial-replace semantics separately from full-overwrite. Both
 * gate identically in `assertTrustedForIntent`; the split exists
 * to keep audit events faithful to the operation actually
 * performed.
 *
 * Why `'stat'` tolerates ENOENT: stat-ing a path that doesn't
 * exist is a legitimate existence check (a route handler asking
 * "should I 404?" before letting a downstream call fail with a
 * cryptic message). `WorkspaceFileSystem.stat()` re-`lstat`s the
 * resolved path itself and surfaces the natural ENOENT to the
 * caller, so the resolver doesn't need to pre-emptively reject.
 *
 * 日本語
 * 境界の入口で宣言する意図（intent）。呼び出し側（および今後の `policy.ts` モジュール）が
 * 無視リストや信頼の扱いを決めるのに使う。`resolveWithinWorkspace` 自身は intent によって ENOENT
 * （存在しない）の意味を区別する: `'write'` と `'stat'` は末端（leaf）が存在しなくてもよい
 * （これからファイルを作る、あるいは「存在するか？」を尋ねている）が、他の intent では許さない。
 *
 * `'edit'` を `'write'` と別の intent にしているのは、信頼ゲート・監査ペイロード・網羅性チェックが
 * 「部分置換」の意味を「全体上書き」と分けて扱えるようにするためである。`assertTrustedForIntent`
 * では両者は同じように判定されるが、監査イベントを実際に行われた操作に忠実に保つために分けている。
 *
 * `'stat'` が ENOENT を許容する理由: 存在しないパスを stat することは正当な存在確認である
 * （ルートハンドラーが、下流の呼び出しを分かりにくいメッセージで失敗させる前に「404 を返すべきか？」
 * と尋ねる場合など）。`WorkspaceFileSystem.stat()` は解決済みパスを自分で `lstat` し直して自然な
 * ENOENT を呼び出し元に返すので、リゾルバーが先回りして拒否する必要はない。
 */
export type Intent =
  | 'read'
  | 'write'
  | 'edit'
  | 'delete'
  | 'list'
  | 'glob'
  | 'stat';

/**
 * Intents that tolerate a non-existent leaf — see `Intent`'s
 * docstring for why each is in the set. Adding a new intent here
 * is a deliberate decision: the resolver's ancestor walk returns
 * a synthetic canonical path that the caller MUST be prepared to
 * see succeed for nonexistent leaves.
 *
 * 日本語
 * 存在しない末端を許容する intent の集合。それぞれがこの集合に入っている理由は `Intent` の
 * ドキュメントコメントを参照。ここに新しい intent を追加するのは意図的な判断であるべきだ:
 * リゾルバーの祖先探索は合成された正規パスを返すので、呼び出し側は存在しない末端に対して
 * 成功が返ってくることに備えていなければならない。
 */
const ENOENT_TOLERATING_INTENTS: ReadonlySet<Intent> = new Set([
  'write',
  'stat',
]);

/**
 * Detect Windows-targeted path attack patterns that bypass naive
 * boundary checks. Adapted from claude-code's
 * `hasSuspiciousWindowsPathPattern` (`src/utils/permissions/filesystem.ts`).
 *
 * Why detection rather than normalization:
 *
 * 1. Short-name normalization depends on the file existing. For a
 *    write intent the leaf is absent by definition, so normalization
 *    can't run.
 * 2. Filesystem state can change between normalization and access
 *    (TOCTOU), so a "normalized then check" pipeline still admits
 *    races. Detecting the dangerous *literal* on input closes that
 *    window.
 * 3. The patterns are cheap to detect and produce zero false
 *    positives on legitimate POSIX filenames the daemon expects to
 *    receive (workspace files are project sources / configs, never
 *    `\\?\` long-path prefixes).
 *
 * Checked patterns:
 * - NTFS ADS (`:` after position 2 — drive-letter slot exempted)
 * - 8.3 short names (`~\d`)
 * - Long-path prefixes (`\\?\`, `\\.\`, `//?/`, `//./`)
 * - Trailing dots / spaces (Windows strips during resolution)
 * - DOS device names as final extension (`.CON`, `.PRN`, ...)
 * - Three-or-more consecutive dots used as a path component
 * - UNC prefix (`\\server\share`, `//server/share`) — also blocks
 *   loopback DNS / SMB lookups during resolution.
 *
 * NTFS-on-Linux mounts (`ntfs-3g`) admit the same bypasses except
 * the colon syntax (which only the Windows kernel parses), so the
 * platform gate exists only for the ADS branch; everything else is
 * checked unconditionally.
 *
 * 日本語
 * 素朴な境界チェックを迂回する、Windows を狙ったパス攻撃パターンを検出する。claude-code の
 * `hasSuspiciousWindowsPathPattern`（`src/utils/permissions/filesystem.ts`）を改変したもの。
 *
 * 正規化ではなく検出にしている理由:
 *
 * 1. 短い名前（8.3 形式）の正規化はファイルが存在することに依存する。write の intent では
 *    定義上末端が存在しないので、正規化を実行できない。
 * 2. 正規化とアクセスの間にファイルシステムの状態が変わりうる（TOCTOU: Time-of-check to
 *    time-of-use）ため、「正規化してから検査する」流れでは競合を許してしまう。入力時点で
 *    危険な *文字列そのもの* を検出すれば、その隙間を塞げる。
 * 3. これらのパターンは検出が安価で、デーモンが受け取ると想定する正当な POSIX ファイル名に対して
 *    誤検出がゼロである（ワークスペースのファイルはプロジェクトのソースや設定であり、
 *    `\\?\` のような長いパスのプレフィックスを持つことはない）。
 *
 * 検査するパターン:
 * - NTFS の代替データストリーム（ADS）（位置 2 以降の `:`。ドライブ文字の位置は除外）
 * - 8.3 形式の短い名前（`~\d`）
 * - 長いパスのプレフィックス（`\\?\`、`\\.\`、`//?/`、`//./`）
 * - 末尾のドットや空白（Windows は解決時に除去してしまう）
 * - 最後の拡張子としての DOS デバイス名（`.CON`、`.PRN` など）
 * - パス要素として使われる 3 個以上連続したドット
 * - UNC プレフィックス（`\\server\share`、`//server/share`）— 解決中のループバック DNS や SMB の
 *   問い合わせも防ぐ。
 *
 * Linux 上の NTFS マウント（`ntfs-3g`）でも、コロン構文（Windows カーネルしか解釈しない）以外は
 * 同じ迂回が成立する。そのためプラットフォームでの分岐は ADS の判定だけにあり、それ以外は
 * 無条件に検査する。
 * 【注意: 実装との差異】「プラットフォーム分岐は ADS だけ」とあるが、実装では 8.3 短縮名
 * （`~\d+`）の検査も `process.platform === 'win32'` に限定されている（関数内のコメントで理由を説明）。
 * また DOS デバイス名は「最後の拡張子」に限らず、要素の先頭・中間の拡張子でも検出する実装になっている。
 */
export function hasSuspiciousPathPattern(p: string): boolean {
  if (process.platform === 'win32') {
    const colonIndex = p.indexOf(':', 2);
    if (colonIndex !== -1) return true;
  }
  // NTFS 8.3 short-name suffix: `LONGFILENAME~1.TXT`. Two fixes
  // over the original `/~\d/`:
  //
  // 1. Multi-digit (`~10`, `~99`) — NTFS allocates `~1`..`~4` for
  //    the first 4 collisions, then switches to a hashed scheme
  //    where `~10` and above are real, common short names. The
  //    original regex missed those entirely.
  // 2. Gate on Windows — on POSIX, `~\d` is a legitimate filename
  //    character used by editor swap files (`file~1.swp`),
  //    backup tools (`notes~2.md`, `backup~1.txt`), and version
  //    schemes. The daemon's actual filesystem on Linux/macOS
  //    isn't NTFS, so 8.3 interpretation doesn't apply and
  //    rejecting these is a false positive that breaks
  //    legitimate workflows. NTFS-on-Linux mounts (`ntfs-3g`) are
  //    rare enough that we accept the residual gap; operators
  //    mounting NTFS into a daemon workspace can disable
  //    suspicious-pattern rejection at the route layer.
  //
  // 日本語
  // NTFS の 8.3 短縮名のサフィックス: `LONGFILENAME~1.TXT`。元の `/~\d/` に対して 2 点を修正している:
  //
  // 1. 複数桁（`~10`、`~99`）— NTFS は最初の 4 回の衝突には `~1`〜`~4` を割り当て、その後は
  //    ハッシュ方式に切り替わるため、`~10` 以上も実在する一般的な短縮名である。元の正規表現は
  //    それらを完全に見落としていた。
  // 2. Windows に限定 — POSIX では `~\d` はエディタのスワップファイル（`file~1.swp`）、バックアップ
  //    ツール（`notes~2.md`、`backup~1.txt`）、バージョン付けの命名などで使われる正当なファイル名の
  //    文字である。Linux/macOS 上のデーモンの実際のファイルシステムは NTFS ではないので 8.3 の解釈は
  //    当てはまらず、これらを拒否するのは正当な作業を壊す誤検出になる。Linux 上の NTFS マウント
  //    （`ntfs-3g`）は十分にまれなので、残る隙間は受け入れる。NTFS をデーモンのワークスペースに
  //    マウントする運用者は、ルート層で疑わしいパターンの拒否を無効にできる。
  if (process.platform === 'win32' && /~\d+/.test(p)) return true;
  if (
    p.startsWith('\\\\?\\') ||
    p.startsWith('\\\\.\\') ||
    p.startsWith('//?/') ||
    p.startsWith('//./')
  ) {
    return true;
  }
  if (
    (p.startsWith('\\\\') && p.length > 2 && p[2] !== '\\') ||
    (p.startsWith('//') && p.length > 2 && p[2] !== '/')
  ) {
    // UNC prefix `\\server\share` / `//server/share` — never legitimate
    // input from a daemon client. The earlier long-path check covers
    // the special device variants (`\\?\`, `\\.\`).
    // UNC プレフィックス `\\server\share` / `//server/share` — デーモンのクライアントからの正当な入力
    // ではあり得ない。特殊なデバイス形式（`\\?\`、`\\.\`）は手前の長いパスの検査で扱っている。
    return true;
  }
  // 【補足】`...` のように 3 個以上のドットだけからなるパス要素を拒否する。
  if (/(^|\/|\\)\.{3,}(\/|\\|$)/.test(p)) return true;
  // Per-component checks below: skip empty segments and the legitimate
  // POSIX traversal tokens `.` / `..`. Bare `.` and `..` are fine
  // inputs — the boundary's `path.resolve` + `isWithinRoot` will reject
  // any traversal that lands outside the workspace.
  // 以下はパス要素ごとの検査: 空の要素と、POSIX の正当な移動トークン `.` / `..` は飛ばす。
  // 単独の `.` や `..` は問題のない入力で、ワークスペース外に出る移動は境界の `path.resolve` と
  // `isWithinRoot` が拒否する。
  for (const seg of p.split(/[\\/]/)) {
    if (seg === '' || seg === '.' || seg === '..') continue;
    // 【補足】末尾がドットまたは空白の要素（Windows は解決時に削除するため、別名として悪用できる）。
    if (/[.\s]+$/.test(seg)) return true;
    // DOS / NTFS reserved device names. The Windows kernel treats
    // these as device handles regardless of extension, so all four
    // forms are reserved:
    //   - bare:        `CON`, `NUL`, `LPT1`
    //   - first-ext:   `CON.txt`, `NUL.dat`, `COM1.json`
    //   - last-ext:    `file.CON`, `audit.PRN`, `bar.LPT9`
    //   - any-ext:     `CON.foo.bar`
    // The earlier regex anchored to `$` only caught the last-ext
    // form. Anchor to either start (bare or first-ext) or `.`
    // (last-ext or middle-ext) to cover the full set. Names
    // containing the reserved word as a substring of a longer
    // segment (e.g. `BACON`, `concat.txt`) are NOT reserved — the
    // boundary anchor `(^|\.)` keeps those legitimate.
    //
    // 日本語
    // DOS / NTFS の予約デバイス名。Windows カーネルは拡張子に関係なくこれらをデバイスハンドルとして
    // 扱うので、次の 4 形式すべてが予約されている:
    //   - 単独:          `CON`、`NUL`、`LPT1`
    //   - 先頭＋拡張子:  `CON.txt`、`NUL.dat`、`COM1.json`
    //   - 最後の拡張子:  `file.CON`、`audit.PRN`、`bar.LPT9`
    //   - 任意の拡張子:  `CON.foo.bar`
    // 以前の正規表現は `$` にだけ固定していたため、最後の拡張子の形しか捕まえられなかった。
    // 先頭（単独・先頭＋拡張子）または `.`（最後・中間の拡張子）に固定することで全体をカバーする。
    // より長い要素の部分文字列として予約語を含む名前（例: `BACON`、`concat.txt`）は予約されて
    // いない — 境界の固定 `(^|\.)` がそれらを正当なものとして残す。
    if (/(^|\.)(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\.|$)/i.test(seg)) {
      return true;
    }
  }
  return false;
}

/** Default ancestor-walk depth limit for ENOENT fallback. （ENOENT 時のフォールバックで祖先をたどる深さの既定上限。シンボリックリンク連鎖の上限にも流用される） */
const MAX_ANCESTOR_HOPS = 40;

/**
 * Module-level memo cache for `boundWorkspace → canonical`
 * mapping. The factory already canonicalizes once at build time,
 * so the inner call inside `resolveWithinWorkspace` is paying for
 * a redundant `realpathSync.native` per request. The cache turns
 * subsequent calls with the same `boundWorkspace` into an O(1)
 * Map lookup; first call still pays the syscall (idempotent on
 * already-canonical input).
 *
 * Cache size is bounded only by the number of *distinct* workspace
 * roots a daemon ever sees. Multi-root IDE sessions add one entry
 * per folder; entries never have to be evicted because realpath
 * is functional (a path's canonical form doesn't change unless
 * the path is moved on disk, in which case the bound workspace
 * is wrong elsewhere too).
 *
 * 日本語
 * `boundWorkspace → 正規形` の対応を覚えておくモジュールレベルのメモ化キャッシュ。ファクトリーは
 * 構築時にすでに一度正規化しているので、`resolveWithinWorkspace` 内部での呼び出しはリクエストごとに
 * 冗長な `realpathSync.native` を払っていることになる。キャッシュにより、同じ `boundWorkspace` での
 * 2 回目以降の呼び出しは O(1) の Map 参照になる。初回だけはシステムコールのコストを払う
 * （すでに正規形の入力に対しては冪等）。
 *
 * キャッシュの大きさは、デーモンがこれまでに見た *異なる* ワークスペースルートの数だけで上限が
 * 決まる。マルチルートの IDE セッションではフォルダーごとに 1 エントリ増える。realpath は関数的
 * （パスがディスク上で移動されない限り正規形は変わらず、移動された場合は結び付いたワークスペースが
 * 他の箇所でもおかしくなる）なので、エントリを追い出す必要はない。
 */
const CANONICAL_BOUND_CACHE = new Map<string, string>();
function canonicalizeBoundWorkspaceCached(boundWorkspace: string): string {
  const cached = CANONICAL_BOUND_CACHE.get(boundWorkspace);
  if (cached !== undefined) return cached;
  const canonical = canonicalizeWorkspace(boundWorkspace);
  CANONICAL_BOUND_CACHE.set(boundWorkspace, canonical);
  return canonical;
}

// 【補足】単一または複数のワークスペースルートを正規化し、重複を除いた配列を返す（先頭がプライマリ）。
// 空配列は呼び出し側の誤りなので parse_error。
function canonicalizeBoundWorkspacesCached(
  boundWorkspaces: string | readonly string[],
): string[] {
  const inputs =
    typeof boundWorkspaces === 'string' ? [boundWorkspaces] : boundWorkspaces;
  if (inputs.length === 0) {
    throw new FsError(
      'parse_error',
      'boundWorkspaces must include at least one workspace root',
    );
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const workspace of inputs) {
    const canonical = canonicalizeBoundWorkspaceCached(workspace);
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    out.push(canonical);
  }
  return out;
}

// 【補足】absolute を含むワークスペースルートのうち、最も長い（最も内側の）ものを返す。
// ネストしたルートがある場合に、より具体的なルートを選ぶため。どれにも含まれなければ undefined。
function findContainingWorkspace(
  absolute: string,
  boundWorkspaces: readonly string[],
): string | undefined {
  let match: string | undefined;
  for (const workspace of boundWorkspaces) {
    if (
      isWithinRoot(absolute, workspace) &&
      (match === undefined || workspace.length > match.length)
    ) {
      match = workspace;
    }
  }
  return match;
}

/**
 * Walk up `absolute` until a component exists on disk. Returns the
 * existing ancestor and the trailing components that don't exist
 * yet, joined with the platform separator. Used by the ENOENT
 * fallback in `resolveWithinWorkspace` to canonicalize the existing
 * portion (resolving any symlink in the parent chain) before
 * boundary-checking the eventual write target.
 *
 * 日本語
 * ディスク上に存在する要素に行き当たるまで `absolute` を上へたどる。存在する祖先と、まだ存在しない
 * 末尾の要素（プラットフォームの区切り文字で連結）を返す。`resolveWithinWorkspace` の ENOENT 時の
 * フォールバックで、最終的な書き込み先の境界チェックを行う前に、存在する部分を正規化する
 * （親の連鎖にあるシンボリックリンクを解決する）ために使う。
 * 【補足】例: `/ws/a/b/c.txt` で `/ws/a` までしか存在しなければ { ancestor: '/ws/a', tail: 'b/c.txt' }。
 */
async function findExistingAncestor(
  absolute: string,
): Promise<{ ancestor: string; tail: string }> {
  let current = absolute;
  const tailParts: string[] = [];
  for (let i = 0; i < MAX_ANCESTOR_HOPS; i++) {
    let stat: Awaited<ReturnType<typeof fsp.stat>> | null = null;
    try {
      stat = await fsp.stat(current);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        // POSIX returns `ENOTDIR` when a regular file occupies a
        // path segment we tried to traverse through; Windows
        // returns `ENOENT` for the same case (CI failure on
        // commit a81ada43f flagged the divergence). Either errno
        // means "the *current* path doesn't resolve" — keep
        // walking up and let the post-walk dirent-kind check
        // below decide whether to accept the ancestor.
        // POSIX は、通過しようとしたパス要素を通常ファイルが占めているとき `ENOTDIR` を返す。
        // Windows は同じ状況で `ENOENT` を返す（commit a81ada43f の CI 失敗でこの差異が判明した）。
        // どちらの errno も「*現在の* パスが解決できない」ことを意味するので、上へたどり続け、
        // 下にある探索後の種類（dirent kind）チェックに祖先を受け入れるかどうかを判断させる。
      } else {
        throw err;
      }
    }
    if (stat) {
      // A regular file sits where the request expected a directory
      // (e.g. write target `${ws}/file.txt/child`, where
      // `file.txt` is a regular file). Without this check the
      // walk would happily return the file's parent as the
      // canonical ancestor and let the eventual write surface a
      // confusing late failure. Reject up-front with
      // `parse_error`. `fsp.stat` follows symlinks, so
      // `stat.isDirectory()` reflects the symlink target's kind —
      // exactly what we want. Cross-platform: works the same on
      // POSIX and Windows because the kind check fires regardless
      // of which errno surfaced during the walk-up.
      //
      // 日本語
      // リクエストがディレクトリを期待した位置に通常ファイルがある（例: 書き込み先
      // `${ws}/file.txt/child` で `file.txt` が通常ファイル）。このチェックが無いと、探索はそのファイルの
      // 親を正規の祖先として平然と返し、最終的な書き込みで分かりにくい遅い失敗が起きる。
      // `parse_error` で事前に拒否する。`fsp.stat` はシンボリックリンクをたどるので、
      // `stat.isDirectory()` はリンク先の種類を反映する — まさに望む挙動である。探索中にどの errno が
      // 出たかに関係なく種類チェックが働くので、POSIX でも Windows でも同じように動作する。
      if (tailParts.length > 0 && !stat.isDirectory()) {
        throw new FsError(
          'parse_error',
          `path component is not a directory: ${absolute}`,
          {
            hint: 'a non-directory file occupies a path segment',
          },
        );
      }
      return { ancestor: current, tail: tailParts.join(path.sep) };
    }
    const parent = path.dirname(current);
    if (parent === current) {
      throw new FsError(
        'path_not_found',
        `no existing ancestor for ${absolute}`,
      );
    }
    tailParts.unshift(path.basename(current));
    current = parent;
  }
  throw new FsError(
    'path_not_found',
    `path traversal exceeded ${MAX_ANCESTOR_HOPS} hops while finding ancestor`,
    {
      hint: 'path is too deeply nested or filesystem is responding unexpectedly',
    },
  );
}

/**
 * Resolve a daemon-input path to an absolute, symlink-canonicalized
 * `ResolvedPath` that is provably inside one workspace root. Throws
 * `FsError` on any boundary violation.
 *
 * Algorithm (#4175 PR 18 plan, claude-code-style chain check):
 *
 * 1. Reject suspicious literal patterns before any I/O.
 * 2. Resolve against the primary workspace to absolutize relative inputs.
 * 3. Cheap pre-filter: textual containment check rejects obvious
 *    escapes from every registered root without paying for `realpath`.
 * 4. `fs.promises.realpath` on the absolute path. Node's realpath
 *    follows the entire symlink chain natively (SYMLOOP_MAX-bounded);
 *    if any hop escapes the workspace, the final canonical lands
 *    outside and step 5 catches it.
 * 5. ENOENT (write/stat intents): walk up to first existing ancestor,
 *    realpath the ancestor, re-attach the unresolved tail. The tail
 *    can't introduce new symlinks (it doesn't exist), so the joined
 *    result is the actual write target the OS will use.
 * 6. Final containment check against every registered workspace root.
 *    If realpath leaves all roots after the literal request was admitted,
 *    classify as `symlink_escape`; otherwise as `path_outside_workspace`.
 *
 * The brand on the return type is the contract that PR 19/20 routes
 * may not construct one without going through this function.
 *
 * 日本語
 * デーモンへの入力パスを、シンボリックリンクを正規化した絶対パス `ResolvedPath` に解決する。
 * 結果はいずれかのワークスペースルートの内側にあることが保証される。境界違反があれば `FsError` を送出する。
 *
 * アルゴリズム（#4175 PR 18 の計画。claude-code 方式の連鎖チェック）:
 *
 * 1. I/O の前に疑わしい文字列パターンを拒否する。
 * 2. プライマリワークスペースを基準に解決し、相対入力を絶対パスにする。
 * 3. 安価な事前フィルター: 文字列上の包含チェックで、登録済みのどのルートからも明らかに脱出して
 *    いるものを `realpath` のコストを払わずに拒否する。
 * 4. 絶対パスに対して `fs.promises.realpath` を実行する。Node の realpath はシンボリックリンクの
 *    連鎖全体をネイティブにたどる（SYMLOOP_MAX が上限）。途中のどれかがワークスペースから脱出すれば
 *    最終的な正規パスは外側に着地し、手順 6 で捕まえる。
 * 5. ENOENT（write/stat の intent）: 最初に存在する祖先まで上へたどり、その祖先を realpath し、
 *    未解決の末尾を付け直す。末尾は存在しないので新たなシンボリックリンクを持ち込めず、連結結果は
 *    OS が実際に使う書き込み先になる。
 * 6. 登録済みのすべてのワークスペースルートに対する最終的な包含チェック。文字列上の要求が許可された
 *    後に realpath がすべてのルートの外に出た場合は `symlink_escape`、それ以外は
 *    `path_outside_workspace` に分類する。
 *
 * 戻り値の型のブランドは、PR 19/20 のルートがこの関数を通さずに ResolvedPath を作れないという約束である。
 * 【補足】手順 2〜3 の間にもう 1 段ある: 入力が絶対パスで文字列上どのルートにも含まれない場合でも、
 * realpath（存在しなければ祖先の realpath）した結果がルート内に入れば受け入れる。これは
 * macOS の `/var` → `/private/var` のように、正規形でない絶対パスで指定されたケースのため。
 */
export async function resolveWithinWorkspace(
  input: string,
  boundWorkspaces: string | readonly string[],
  intent: Intent,
): Promise<ResolvedPath> {
  if (typeof input !== 'string' || input.length === 0) {
    throw new FsError('parse_error', 'path must be a non-empty string');
  }
  if (hasSuspiciousPathPattern(input)) {
    throw new FsError(
      'path_outside_workspace',
      `path contains suspicious pattern: ${input}`,
      {
        hint: 'paths with NTFS ADS, 8.3 short names, UNC prefixes, or trailing dots are rejected outright',
      },
    );
  }

  const boundCanonicals = canonicalizeBoundWorkspacesCached(boundWorkspaces);
  const primary = boundCanonicals[0];
  if (primary === undefined) {
    throw new FsError(
      'parse_error',
      'boundWorkspaces must include at least one workspace root',
    );
  }
  const absolute = path.resolve(primary, input);
  let boundCanonical = findContainingWorkspace(absolute, boundCanonicals);
  let preResolvedCanonical: string | undefined;

  if (boundCanonical === undefined && path.isAbsolute(input)) {
    try {
      preResolvedCanonical = await fsp.realpath(absolute);
      boundCanonical = findContainingWorkspace(
        preResolvedCanonical,
        boundCanonicals,
      );
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        try {
          const { ancestor, tail } = await findExistingAncestor(absolute);
          const ancestorReal = await fsp.realpath(ancestor);
          const canonicalCandidate = tail
            ? path.join(ancestorReal, tail)
            : ancestorReal;
          boundCanonical = findContainingWorkspace(
            canonicalCandidate,
            boundCanonicals,
          );
          if (boundCanonical !== undefined) {
            const finalPathIsSymlink = await fsp
              .lstat(absolute)
              .then((stat) => stat.isSymbolicLink())
              .catch((lstatErr: NodeJS.ErrnoException) => {
                if (lstatErr.code === 'ENOENT' || lstatErr.code === 'ENOTDIR') {
                  return false;
                }
                throw lstatErr;
              });
            if (!finalPathIsSymlink && ENOENT_TOLERATING_INTENTS.has(intent)) {
              preResolvedCanonical = canonicalCandidate;
            }
          }
        } catch (innerErr) {
          const innerCode = (innerErr as NodeJS.ErrnoException)?.code;
          if (innerCode !== 'ENOENT' && innerCode !== 'ENOTDIR') {
            throw innerErr;
          }
          // Leave `boundCanonical` undefined. This fallback is only
          // for non-canonical absolute inputs that still land inside
          // a registered root; missing-path failures should keep the
          // normal path_outside_workspace classification below.
          // `boundCanonical` は undefined のままにしておく。このフォールバックは、正規形ではないが
          // 登録済みのルート内に着地する絶対入力のためだけのものである。パスが存在しないことによる
          // 失敗は、下の通常の path_outside_workspace の分類に任せるべきである。
        }
      } else {
        throw err;
      }
    }
  }

  // Cheap pre-filter on the resolved-but-not-realpathed form. Catches
  // textual `..` escape without an FS call.
  // 解決済みだが realpath していない形に対する安価な事前フィルター。ファイルシステムを呼ばずに
  // 文字列上の `..` による脱出を捕まえる。
  if (boundCanonical === undefined) {
    throw new FsError(
      'path_outside_workspace',
      `path escapes workspace: ${input}`,
    );
  }

  let canonical: string;
  try {
    canonical = preResolvedCanonical ?? (await fsp.realpath(absolute));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' && ENOENT_TOLERATING_INTENTS.has(intent)) {
      // Captured iff the symlink chain validated successfully —
      // we then return this verified canonical instead of falling
      // through to a re-walk from `absolute` (which would
      // re-traverse the chain and could pick up an attacker's
      // mid-walk symlink swap).
      // シンボリックリンクの連鎖の検証に成功した場合に限り値が入る。その場合は `absolute` から
      // たどり直す（連鎖を再びたどるので、攻撃者が途中でリンクを差し替える隙を拾いうる）のではなく、
      // この検証済みの正規パスを返す。
      let symlinkResolvedCanonical: string | null = null;
      // Dangling-symlink write-escape guard. `realpath` follows
      // symlinks, so a path like `<ws>/leak -> /etc/cron.d/evil`
      // (where the target doesn't exist YET) throws ENOENT here.
      // Without this branch the ENOENT-tolerant ancestor walk
      // below would happily walk up to the workspace root and
      // return `<ws>/leak` as the canonical write target — but
      // the OS-level write would follow the symlink to
      // `/etc/cron.d/evil` and create the file there. `lstat`
      // detects the symlink without following it; `readlink` +
      // resolved-target containment closes the loop.
      //
      // 日本語
      // ぶら下がりシンボリックリンク（dangling symlink）による書き込み脱出の防御。`realpath` はリンクを
      // たどるので、`<ws>/leak -> /etc/cron.d/evil`（リンク先が *まだ* 存在しない）のようなパスはここで
      // ENOENT を投げる。この分岐が無いと、下の ENOENT 許容の祖先探索がワークスペースルートまで上り、
      // `<ws>/leak` を正規の書き込み先として返してしまう — しかし OS レベルの書き込みはリンクをたどって
      // `/etc/cron.d/evil` にファイルを作成する。`lstat` はリンクをたどらずに検出でき、`readlink` と
      // 解決後のリンク先の包含チェックで穴を塞ぐ。
      try {
        // Walk the FULL symlink chain via `lstat` + `readlink`,
        // not just one hop. The earlier single-readlink fix was
        // bypassed by `<ws>/leak -> <ws>/middle -> /etc/passwd`
        // (where `middle` is itself a symlink): `findExistingAncestor`
        // uses `fsp.stat` which follows the rest of the chain,
        // landed on the target's parent, and reported the
        // intermediate hop as canonical — letting the OS write
        // follow the full chain to the escape target. The loop
        // below dereferences every layer up to a max-depth bound
        // and tracks visited inodes to surface cycles as
        // `symlink_escape`. Once we reach a non-symlink leaf, we
        // canonicalize that leaf via the deepest-existing-ancestor
        // path (so macOS `/var` vs `/private/var` and Win32 case
        // collapse consistently with `boundCanonical`).
        //
        // 日本語
        // 1 段だけでなく、シンボリックリンクの連鎖 *全体* を `lstat` + `readlink` でたどる。以前の
        // 1 回だけ readlink する修正は `<ws>/leak -> <ws>/middle -> /etc/passwd`（`middle` 自体も
        // リンク）で迂回された: `findExistingAncestor` は残りの連鎖をたどる `fsp.stat` を使うため、
        // リンク先の親に着地し、中間のリンクを正規パスとして報告してしまい、OS の書き込みは連鎖全体を
        // たどって脱出先に到達した。下のループは深さの上限までリンクを 1 層ずつ解決し、訪問済みの
        // inode を記録して循環を `symlink_escape` として表に出す。リンクでない末端に達したら、
        // 最も深い存在する祖先を経由してその末端を正規化する（macOS の `/var` と `/private/var`、
        // Win32 の大文字小文字が `boundCanonical` と一貫して畳み込まれるように）。
        let cursor: string = absolute;
        const visitedInodes = new Set<bigint>();
        let firstHopTarget: string | null = null;
        let resolvedFully = false;
        for (let hop = 0; hop < MAX_ANCESTOR_HOPS; hop++) {
          let linkStat: Awaited<ReturnType<typeof fsp.lstat>>;
          try {
            linkStat = await fsp.lstat(cursor);
          } catch (lstatErr) {
            const lcode = (lstatErr as NodeJS.ErrnoException)?.code;
            if (lcode === 'ENOENT' || lcode === 'ENOTDIR') {
              // Reached a non-existent leaf — no symlink to chase
              // here. Run the deepest-existing-ancestor check on
              // `cursor` so the eventual write target is bounded.
              // 存在しない末端に達した — ここに追うべきリンクはない。`cursor` に対して最も深い
              // 存在する祖先のチェックを行い、最終的な書き込み先を境界内に収める。
              resolvedFully = true;
              break;
            }
            throw lstatErr;
          }
          if (!linkStat.isSymbolicLink()) {
            // Reached a real file/dir — chain terminates here.
            // 実在するファイル/ディレクトリに達した — 連鎖はここで終わる。
            resolvedFully = true;
            break;
          }
          // Detect cycles via inode identity (ino is a bigint on
          // recent Node versions). Some filesystems return 0 for
          // ino (e.g. virtual mounts); the depth bound covers
          // those cases as a fallback.
          // inode の同一性で循環を検出する（最近の Node では ino は bigint）。ファイルシステムによっては
          // ino に 0 を返す（仮想マウントなど）。そうした場合は深さの上限が代わりの防御になる。
          // 【補足】`0n` は bigint のリテラル（Java の BigInteger.ZERO に相当）。
          const ino =
            typeof linkStat.ino === 'bigint'
              ? linkStat.ino
              : BigInt(linkStat.ino as unknown as number);
          if (ino !== 0n && visitedInodes.has(ino)) {
            throw new FsError(
              'symlink_escape',
              `symlink cycle detected at ${cursor}`,
              { hint: 'symlink loops back onto a previously visited inode' },
            );
          }
          if (ino !== 0n) visitedInodes.add(ino);
          const target = await fsp.readlink(cursor);
          const absTarget = path.isAbsolute(target)
            ? target
            : path.resolve(path.dirname(cursor), target);
          if (firstHopTarget === null) firstHopTarget = target;
          cursor = absTarget;
        }
        if (!resolvedFully) {
          throw new FsError(
            'symlink_escape',
            `symlink chain exceeded ${MAX_ANCESTOR_HOPS} hops for ${input}`,
            { hint: 'symlink chain is too long or contains a cycle' },
          );
        }
        // Only run the containment check when we actually traversed
        // at least one symlink — `firstHopTarget !== null` means the
        // input was a symlink (vs a path through a non-existent
        // ancestor that wasn't itself a symlink). The verified
        // `canonicalTarget` becomes the function's result; we DO
        // NOT re-walk from `absolute` afterwards, since that would
        // open a TOCTOU window between the check and the re-walk
        // where an attacker swapping an intermediate symlink
        // could produce a different canonical than the one we
        // just verified.
        //
        // 日本語
        // 包含チェックは、実際に少なくとも 1 つのシンボリックリンクをたどった場合にだけ行う。
        // `firstHopTarget !== null` は入力がリンクだった（存在しない祖先を通るがそれ自体はリンクでない
        // パスではない）ことを意味する。検証済みの `canonicalTarget` が関数の結果になり、その後
        // `absolute` からたどり直すことは *しない*。たどり直すと、チェックと再探索の間に TOCTOU の隙が
        // 生まれ、攻撃者が中間のリンクを差し替えることで、検証したばかりのものとは別の正規パスを
        // 生み出せてしまうからである。
        if (firstHopTarget !== null) {
          const { ancestor: targetAncestor, tail: targetTail } =
            await findExistingAncestor(cursor);
          const targetAncestorReal = await fsp.realpath(targetAncestor);
          const canonicalTarget = targetTail
            ? path.join(targetAncestorReal, targetTail)
            : targetAncestorReal;
          if (
            !boundCanonicals.some((root) => isWithinRoot(canonicalTarget, root))
          ) {
            throw new FsError(
              'symlink_escape',
              `dangling symlink target escapes workspace: ${input}`,
              {
                // Hint must NOT embed the symlink target — `recordDenied`
                // forwards `hint` into `fs.denied` even in privacy mode,
                // and an absolute outside-target string would leak the
                // attacker's intended exfiltration path through audit
                // events. Operators wanting the actual target value
                // run with `QWEN_AUDIT_RAW_PATHS=1` and read it from
                // `relPath` / `message`.
                // hint にリンク先を埋め込んではならない — `recordDenied` はプライバシーモードでも
                // `hint` を `fs.denied` に転送するため、ワークスペース外の絶対パス文字列は攻撃者が
                // 意図した持ち出し先のパスを監査イベント経由で漏らしてしまう。実際のリンク先を
                // 知りたい運用者は `QWEN_AUDIT_RAW_PATHS=1` で実行し、`relPath` / `message` から読む。
                hint: 'symlink chain leaves the workspace; enable QWEN_AUDIT_RAW_PATHS for the resolved target',
              },
            );
          }
          symlinkResolvedCanonical = canonicalTarget;
        }
      } catch (err2) {
        if (err2 instanceof FsError) throw err2;
        // `lstat` ENOENT on the very first hop means the input
        // path itself doesn't exist (input is a path through a
        // non-existent ancestor) — no symlink to worry about;
        // fall through to the ancestor walk.
        // 最初の段での `lstat` の ENOENT は、入力パス自体が存在しない（存在しない祖先を通るパス）
        // ことを意味する — 気にすべきリンクはないので、祖先の探索へ進む。
        const code2 = (err2 as NodeJS.ErrnoException)?.code;
        if (code2 !== 'ENOENT') throw err2;
      }
      // If the symlink-walk produced a verified canonical, use it
      // instead of re-walking from `absolute` (which would discard
      // the verification and admit a TOCTOU swap window). The
      // re-walk is only the right behavior when no symlink was
      // present at all.
      // シンボリックリンクの探索が検証済みの正規パスを生み出したなら、`absolute` からたどり直す
      // （検証を捨てて TOCTOU による差し替えの隙を許してしまう）のではなく、それを使う。
      // たどり直しが正しいのは、リンクがまったく存在しなかった場合だけである。
      if (symlinkResolvedCanonical !== null) {
        canonical = symlinkResolvedCanonical;
      } else {
        const { ancestor, tail } = await findExistingAncestor(absolute);
        const ancestorReal = await fsp.realpath(ancestor);
        canonical = tail ? path.join(ancestorReal, tail) : ancestorReal;
      }
    } else if (code === 'ENOENT') {
      throw new FsError('path_not_found', `path does not exist: ${input}`, {
        cause: err,
      });
    } else if (code === 'ELOOP') {
      throw new FsError(
        'symlink_escape',
        `symlink loop or chain too long for ${input}`,
        {
          cause: err,
          hint: 'a symlink in the path forms a cycle or exceeds SYMLOOP_MAX',
        },
      );
    } else if (code === 'EACCES') {
      throw new FsError(
        'permission_denied',
        `permission denied resolving ${input}`,
        { cause: err },
      );
    } else {
      throw err;
    }
  }

  // 【補足】最終的な包含チェック（手順 6）。正規化で値が変わっていればリンク経由の脱出
  // （symlink_escape）、変わっていなければ単純な範囲外（path_outside_workspace）と分類する。
  if (!boundCanonicals.some((root) => isWithinRoot(canonical, root))) {
    const kind: FsErrorKind =
      canonical !== absolute ? 'symlink_escape' : 'path_outside_workspace';
    throw new FsError(
      kind,
      kind === 'symlink_escape'
        ? `symlink resolves outside workspace: ${input}`
        : `path escapes workspace: ${input}`,
    );
  }

  return canonical as ResolvedPath;
}
