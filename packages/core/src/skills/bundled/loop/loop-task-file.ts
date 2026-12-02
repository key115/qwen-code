/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createDebugLogger } from '../../../utils/debugLogger.js';

// 【補足】このファイルの役割: `/loop` の発火ごとに、ループのタスク一覧ファイル `loop.md` を
// 安全に読み込む。候補はプロジェクトの `.qwen/loop.md` → ホームの `~/.qwen/loop.md`（QWEN_HOME 対応）の順。
// - 呼び出し元: loop-tick-resolver.ts の LoopTickResolver.resolve()（ティックごと）。
//   コアのバレル（packages/core/src/index.ts）からも再エクスポートされ、直接呼ばれ得る。
// - loop.md の内容はそのままモデルへ渡るプロンプトになるため、セキュリティ上の防御が多い:
//   信頼されていないフォルダーではプロジェクト側を読まない、シンボリックリンク・ハードリンクによる
//   機密ファイル（.env や SSH 鍵）の持ち出しを防ぐ、FIFO 等でティックが固まらないようにする、
//   サイズ上限（25KB）で巨大ファイルを全読みしない、など。

const debugLogger = createDebugLogger('LOOP_TASK_FILE');

// 【補足】loop.md の読み込み上限バイト数。超えた分は切り捨て、truncated=true を返す。
// `25_000` の `_` は数値リテラルの桁区切り（Java の 25_000 と同じ）。
export const LOOP_TASK_FILE_MAX_BYTES = 25_000;

/** Which candidate a found loop.md came from. The caller maps this to a label
 * (an exhaustive map fails closed if a new candidate is added).
 * （見つかった loop.md がどの候補由来か。呼び出し側がこれをラベルに対応付ける
 * （網羅的なマップにしているので、候補が増えるとコンパイルが通らず安全側に倒れる）。） */
export type LoopTaskFileSource = 'project' | 'home';

// 【補足】読み込み結果の判別可能ユニオン（discriminated union）。status を見て分岐すると、
// TypeScript が 'found' 側でだけ content などにアクセスできるよう型を絞り込む。
export type LoopTaskFileResult =
  | {
      status: 'found';
      path: string;
      source: LoopTaskFileSource;
      content: string;
      truncated: boolean;
    }
  | {
      status: 'missing';
      checkedPaths: string[];
    };

// 【補足】readLoopTaskFile() のオプション。projectRoot はプロジェクト（作業ディレクトリ）のルート。
export interface ReadLoopTaskFileOptions {
  projectRoot: string;
  /**
   * Confinement root for the home candidate's resolved (symlink-followed)
   * target — a target escaping this dir (e.g. `-> /etc/passwd`) is refused while
   * an in-root dotfile symlink is followed. Pass `$QWEN_HOME` when set, else
   * `$HOME` (see `homeQwenDir`).
   *
   * 日本語
   * ホーム候補の（シンボリックリンクをたどった）実体パスを閉じ込める基準ディレクトリ。
   * ここから外へ出る先（例: `-> /etc/passwd`）は拒否し、この中のドットファイルへのリンクはたどる。
   * `$QWEN_HOME` が設定されていればそれを、なければ `$HOME` を渡す（`homeQwenDir` 参照）。
   */
  homeDir: string;
  /**
   * Directory holding the home/global `loop.md` candidate (`<homeQwenDir>/loop.md`).
   * Pass the QWEN_HOME-aware global dir (`Storage.getGlobalQwenDir()`) so a
   * relocated config home is honored instead of always reading the real OS home.
   * Defaults to `<homeDir>/.qwen` so a direct barrel caller keeps the `~/.qwen`
   * layout.
   *
   * 日本語
   * ホーム/グローバル側の `loop.md` 候補（`<homeQwenDir>/loop.md`）を置くディレクトリ。
   * QWEN_HOME を考慮したグローバルディレクトリ（`Storage.getGlobalQwenDir()`）を渡し、
   * 設定ホームが移されている場合も実際の OS ホームではなくそちらを読むようにする。
   * 省略時は `<homeDir>/.qwen` で、バレル経由の直接呼び出しでも `~/.qwen` 構成を保つ。
   */
  homeQwenDir?: string;
  /**
   * When false, the project `.qwen/loop.md` candidate is skipped entirely — it
   * is repo-controlled, so an untrusted workspace must not read it and feed it
   * to the model. Callers pass the legacy folder-trust check: loop.md is prompt
   * content, while the stricter explicit-trust gate covers executable repo
   * content such as project hooks. The home/global `~/.qwen/loop.md` is
   * user-owned and always allowed.
   *
   * Defaults to false (fail-secure): this function is re-exported from the core
   * barrel, so a caller that omits the option must NOT silently read an
   * untrusted workspace's repo-controlled file — callers opt IN by passing the
   * trust-derived value explicitly.
   *
   * 日本語
   * false のとき、プロジェクトの `.qwen/loop.md` 候補は完全にスキップされる。
   * これはリポジトリ側が制御できるファイルなので、信頼されていないワークスペースでは読んで
   * モデルへ渡してはならない。呼び出し側は従来のフォルダー信頼（folder-trust）判定を渡す:
   * loop.md はプロンプト内容であり、より厳しい明示的信頼ゲートはプロジェクトフック等の
   * 実行可能なリポジトリ内容を対象とする。ホーム/グローバルの `~/.qwen/loop.md` は
   * ユーザー自身の所有なので常に許可される。
   *
   * 既定値は false（フェイルセキュア）: この関数はコアのバレルから再エクスポートされているため、
   * オプションを省略した呼び出しが信頼されていないワークスペースのファイルを黙って読んでは
   * ならない。呼び出し側は信頼判定から得た値を明示的に渡してオプトインする。
   */
  allowProjectFile?: boolean;
  /**
   * Per-resolver cache for the boundary `fs.realpath()` results. LoopTickResolver
   * passes its own instance-scoped Map so the cache lifetime is tied to the
   * resolver (rebuilt on `/cd`, cleared by `resetCache()`) instead of living
   * forever at module scope. Omitted by direct barrel callers, who fall back to a
   * process-lifetime cache. Eviction-on-failure is preserved either way.
   *
   * 日本語
   * 境界ディレクトリに対する `fs.realpath()` の結果を、リゾルバーごとにキャッシュする Map。
   * LoopTickResolver はインスタンス専用の Map を渡すので、キャッシュの寿命がリゾルバーに結びつく
   * （`/cd` で作り直され、`resetCache()` でクリアされる）。モジュールスコープに永続させない。
   * バレル経由の直接呼び出しでは省略され、プロセス寿命のキャッシュにフォールバックする。
   * どちらの場合も「失敗したら削除する」挙動は保たれる。
   * 【補足】値が Promise なのは、同時に複数回呼ばれても realpath を 1 回で済ませるため（Promise の共有）。
   */
  realDirCache?: Map<string, Promise<string>>;
}

/**
 * Process-lifetime fallback `fs.realpath(dir)` cache for the two confinement
 * boundaries — the workspace root and the home dir. Used only by direct callers
 * of this re-exported function that don't supply their own cache; resolver-driven
 * ticks pass an instance-scoped cache (see `ReadLoopTaskFileOptions.realDirCache`)
 * so the boundary realpath stays invalidatable and a long-lived process can't pin
 * a stale boundary after a `/cd` or symlink re-point. Keyed by the TRUSTED dir the
 * caller passes (never a path derived from file contents), so a caller can't widen
 * a boundary with a stale/broader path.
 *
 * 日本語
 * 2 つの閉じ込め境界（ワークスペースルートとホームディレクトリ）に対する、プロセス寿命の
 * フォールバック用 `fs.realpath(dir)` キャッシュ。自前のキャッシュを渡さない、再エクスポートされた
 * この関数の直接呼び出しだけが使う。リゾルバー経由のティックはインスタンス専用キャッシュを渡すので
 * （`ReadLoopTaskFileOptions.realDirCache` 参照）、境界の realpath は無効化可能なままで、長寿命の
 * プロセスが `/cd` やシンボリックリンクの付け替え後に古い境界を握り続けることはない。
 * キーは呼び出し側が渡す「信頼できる」ディレクトリ（ファイル内容由来のパスではない）なので、
 * 呼び出し側が古い・より広いパスで境界を広げることはできない。
 */
const moduleRealDirCache = new Map<string, Promise<string>>();

// 【補足】dir の実体パス（シンボリックリンク解決後）をキャッシュ付きで返す。
function resolveRealDir(
  dir: string,
  cache: Map<string, Promise<string>>,
): Promise<string> {
  let real = cache.get(dir);
  if (real === undefined) {
    real = fs.realpath(dir);
    // Don't pin a rejection: a transient failure (EACCES, ENOENT) must be
    // retried next tick rather than cached, preserving per-tick error semantics.
    // 日本語
    // 失敗（reject）をキャッシュに固定しない: 一時的な失敗（EACCES, ENOENT）はキャッシュせず
    // 次のティックで再試行させ、ティックごとのエラー挙動を保つ。
    // 【補足】ここの .catch() は削除処理を登録するだけで、呼び出し側へ返す Promise（real）自体の
    // reject は呼び出し側の await でそのまま例外になる。
    real.catch(() => cache.delete(dir));
    cache.set(dir, real);
  }
  return real;
}

/**
 * True when `real` is `root` itself or a descendant of it — the prefix
 * confinement shared by the project and home candidates. The separator isn't
 * double-appended: at a filesystem root `root` is already `/` (or `C:\`), so
 * `root + path.sep` would be `//` / `C:\\`, which no descendant startsWith,
 * wrongly refusing everything — so `real === root` is allowed too.
 *
 * 日本語
 * `real` が `root` 自身またはその子孫なら true。プロジェクト候補とホーム候補で共通の
 * プレフィックスによる閉じ込め判定。区切り文字は二重に付けない: ファイルシステムのルートでは
 * `root` が既に `/`（または `C:\`）なので、`root + path.sep` は `//` や `C:\\` になり、
 * どの子孫もそれで始まらず全部を誤って拒否してしまう。そのため `real === root` も許可している。
 * 【補足】区切り文字を付けて比較するのは、`/home/user` が `/home/user2` を誤って含まないようにするため。
 */
function isWithin(root: string, real: string): boolean {
  if (real === root) {
    return true;
  }
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return real.startsWith(prefix);
}

/**
 * Read at most `LOOP_TASK_FILE_MAX_BYTES + 1` bytes — the one extra byte is the
 * truncation signal and the only thing we need past the cap, so a huge/malicious
 * loop.md is never fully read or decoded. Returns `null` for a non-regular node
 * (e.g. a directory at the loop.md path) so the caller skips to the next
 * candidate. Symlink/escape filtering is the caller's job and already done.
 *
 * 日本語
 * 最大 `LOOP_TASK_FILE_MAX_BYTES + 1` バイトだけ読む。余分な 1 バイトは切り詰めが起きたことの
 * 合図で、上限を超えて必要なのはそれだけなので、巨大・悪意ある loop.md を全部読んだりデコードしたり
 * することはない。通常ファイルでないノード（loop.md の位置にあるディレクトリ等）なら `null` を返し、
 * 呼び出し側は次の候補へ進む。シンボリックリンクや外部への脱出の除外は呼び出し側の責務で、既に済んでいる。
 */
async function readBoundedTaskFile(filePath: string): Promise<Buffer | null> {
  const handle = await fs.open(filePath, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      return null;
    }
    const cap = LOOP_TASK_FILE_MAX_BYTES + 1;
    // Size the buffer to the file (+1 to still detect a file that exceeds the
    // cap), never above cap — so a small loop.md doesn't zero-fill 25 KB every
    // tick. `read` below is bounded by this length too, so a file that grows
    // past `stat.size` between stat and read is still read safely (its tail just
    // isn't seen this tick).
    // 日本語
    // バッファはファイルサイズ（+1 で上限超えも検出可能）に合わせ、上限は超えない。こうすれば小さな
    // loop.md のためにティックごとに 25KB をゼロ埋めせずに済む。下の `read` もこの長さで制限されるので、
    // stat と read の間に `stat.size` を超えて伸びたファイルも安全に読める（伸びた末尾はこのティックでは見えないだけ）。
    const allocSize = Math.min(cap, stat.size + 1);
    const buffer = Buffer.alloc(allocSize);
    let total = 0;
    // A single read() may return short even before EOF; loop until full or EOF.
    // 1 回の read() は EOF 前でも要求より少なく返ることがあるので、満杯か EOF までループする。
    while (total < allocSize) {
      const { bytesRead } = await handle.read(
        buffer,
        total,
        allocSize - total,
        total,
      );
      if (bytesRead === 0) {
        break;
      }
      total += bytesRead;
    }
    return buffer.subarray(0, total);
  } finally {
    // Guard the close so a close failure (e.g. EBADF) can't replace an in-flight
    // read/stat error (e.g. EIO) — JS would otherwise surface the close error and
    // mask the original. Swallow it (debug-log only) and let the original throw.
    // 日本語
    // close をガードし、close の失敗（例: EBADF）が進行中の read/stat のエラー（例: EIO）を
    // 置き換えないようにする。JS では finally 内の例外が元の例外を隠してしまうため。
    // close の失敗は握りつぶし（デバッグログのみ）、元の例外をそのまま投げさせる。
    try {
      await handle.close();
    } catch (closeErr) {
      debugLogger.debug('failed to close loop.md handle', { closeErr });
    }
  }
}

/**
 * Reads `.qwen/loop.md`, project before home, byte-capped at 25 KB. A missing,
 * directory, non-regular, or empty (whitespace-only) path is skipped to the next
 * candidate rather than treated as present; all candidates exhausted → missing.
 * Only the byte cap lives here — the fire-time resolver owns the user-facing
 * truncation notice so the byte-vs-line nuance stays in one place.
 *
 * Project candidate: must be a real regular file at the literal path, and is
 * stat'd BEFORE the blocking open. A symlinked `.qwen/loop.md` is refused
 * outright — a repo-controlled symlink such as `-> ../.env` resolves *inside*
 * the workspace, so confinement alone would pass and exfiltrate that file to the
 * model. A FIFO/socket/device/dir is refused too, so a named pipe can never
 * wedge the tick (a blocking `open` on a FIFO waits for a writer) or be read as
 * a task list. The canonical path is still confined to the workspace root to
 * catch an *ancestor* symlink like a checked-in `.qwen -> /outside` that a
 * final-component `lstat` cannot see. When `allowProjectFile` is false (untrusted
 * folder) the candidate is dropped entirely.
 *
 * Home candidate: `<homeQwenDir>/loop.md` (the QWEN_HOME-aware global dir, not
 * always the real `~/.qwen`). It is the user's own dotfile, so a symlink IS
 * followed (a common, legitimate setup — e.g. into a synced dotfiles repo), but
 * the resolved target must be a regular file AND stay within the home
 * confinement root (`homeDir`: `$QWEN_HOME` or `$HOME`) so a FIFO/device/dir
 * can't hang the tick and an escaping symlink (e.g. `-> /etc/passwd`) can't be
 * exfiltrated.
 *
 * 日本語
 * `.qwen/loop.md` をプロジェクト → ホームの順に、25KB のバイト上限付きで読む。存在しない・
 * ディレクトリ・通常ファイル以外・空（空白のみ）のパスは「存在する」とみなさず次の候補へ進む。
 * すべての候補が尽きたら missing。ここが持つのはバイト上限だけで、ユーザー向けの切り詰め通知は
 * 発火時リゾルバー（loop-tick-resolver.ts）が持つ。バイト単位か行単位かの細かな違いを一か所に保つためである。
 *
 * プロジェクト候補: そのパスにある実在の通常ファイルでなければならず、ブロックし得る open の
 * 前に stat する。シンボリックリンクの `.qwen/loop.md` は即座に拒否する — リポジトリが仕込んだ
 * `-> ../.env` のようなリンクはワークスペース「内」に解決されるため、閉じ込め判定だけでは通過し、
 * そのファイルをモデルへ持ち出してしまう。FIFO/ソケット/デバイス/ディレクトリも拒否する。
 * 名前付きパイプでティックが固まったり（FIFO への open は書き手が現れるまでブロックする）、
 * タスク一覧として読まれたりしないためである。正規化したパスはワークスペースルート内に
 * 閉じ込める。最終要素の `lstat` では見えない「祖先」のシンボリックリンク（チェックインされた
 * `.qwen -> /outside` など）を捕まえるためである。`allowProjectFile` が false（信頼されていない
 * フォルダー）の場合、この候補は丸ごと除外される。
 *
 * ホーム候補: `<homeQwenDir>/loop.md`（QWEN_HOME 対応のグローバルディレクトリで、必ずしも
 * 実際の `~/.qwen` ではない）。ユーザー自身のドットファイルなので、シンボリックリンクは
 * たどる（同期された dotfiles リポジトリへのリンクなど、一般的で正当な構成）。ただし解決先は
 * 通常ファイルであり、かつホームの閉じ込めルート（`homeDir`: `$QWEN_HOME` または `$HOME`）内に
 * とどまる必要がある。FIFO/デバイス/ディレクトリでティックが止まったり、外へ出るリンク
 * （例: `-> /etc/passwd`）で内容が持ち出されたりしないようにするためである。
 *
 * 【補足】引数は分割代入（destructuring）で受け取り、`= 既定値` で省略時の値を与えている
 * （Java のオーバーロードやビルダーの代わりによく使う TypeScript の書き方）。
 */
export async function readLoopTaskFile({
  projectRoot,
  homeDir,
  homeQwenDir = path.join(homeDir, '.qwen'),
  allowProjectFile = false,
  realDirCache = moduleRealDirCache,
}: ReadLoopTaskFileOptions): Promise<LoopTaskFileResult> {
  if (!allowProjectFile) {
    // Repo-controlled file in an untrusted folder — never read it (the
    // candidate is dropped below; this is the trace for why).
    // 日本語
    // 信頼されていないフォルダーのリポジトリ制御ファイルは決して読まない
    // （候補は下で除外される。これはその理由を残すためのログ）。
    debugLogger.debug('skipping project loop.md: folder is untrusted');
  }
  // 【補足】候補リスト。信頼されていればプロジェクト候補を先頭に入れ、ホーム候補は常に入れる。
  // `...(条件 ? [要素] : [])` は条件付きで配列に要素を足す定番の書き方。`as const` で source の型を
  // string ではなくリテラル 'project' に固定し、LoopTaskFileSource に適合させている。
  const candidates: ReadonlyArray<{
    source: LoopTaskFileSource;
    path: string;
  }> = [
    ...(allowProjectFile
      ? [
          {
            source: 'project' as const,
            path: path.join(projectRoot, '.qwen', 'loop.md'),
          },
        ]
      : []),
    { source: 'home', path: path.join(homeQwenDir, 'loop.md') },
  ];

  for (const { source, path: filePath } of candidates) {
    let buffer: Buffer | null;
    try {
      if (source === 'project') {
        // lstat WITHOUT following the final component, BEFORE the blocking open.
        // A symlinked loop.md is the exfiltration vector (it may point at an
        // in-workspace `.env`, which confinement would wave through), so refuse
        // it; a FIFO/socket/device/dir is refused too so open can never block.
        // 日本語
        // 最終要素をたどらない lstat を、ブロックし得る open より前に行う。シンボリックリンクの
        // loop.md は持ち出し経路になる（ワークスペース内の `.env` を指していれば閉じ込め判定を
        // 通過してしまう）ので拒否する。FIFO/ソケット/デバイス/ディレクトリも拒否し、open が
        // 決してブロックしないようにする。
        const projectStat = await fs.lstat(filePath);
        if (projectStat.isSymbolicLink()) {
          debugLogger.debug('skipping symlinked project loop.md', { filePath });
          continue;
        }
        if (!projectStat.isFile()) {
          debugLogger.debug('skipping non-regular project loop.md', {
            filePath,
          });
          continue;
        }
        // A hard-linked loop.md is an ordinary regular file (lstat sees no
        // symlink) but shares a sensitive target's inode (e.g. `ln .env
        // .qwen/loop.md`), so confinement passes on the same fs and the secret
        // would be read every tick. `nlink > 1` is the only tell — refuse it,
        // mirroring canonicalizeKeytermsFile.
        // 日本語
        // ハードリンクされた loop.md は普通の通常ファイルに見える（lstat ではシンボリックリンクに
        // 見えない）が、機密ファイルと inode を共有している（例: `ln .env .qwen/loop.md`）。
        // 同じファイルシステム上なら閉じ込め判定も通り、秘密情報がティックごとに読まれてしまう。
        // 手がかりは `nlink > 1`（リンク数）だけなので拒否する。canonicalizeKeytermsFile と同じ方針。
        if (projectStat.nlink > 1) {
          debugLogger.debug('skipping hard-linked project loop.md', {
            filePath,
          });
          continue;
        }
        // A final-component lstat can't see an ANCESTOR symlink (e.g. a
        // checked-in `.qwen -> /outside`); realpath resolves it, so confine the
        // canonical path to the workspace root before reading.
        // 日本語
        // 最終要素の lstat では祖先のシンボリックリンク（例: チェックインされた `.qwen -> /outside`）
        // は見えない。realpath ならそれも解決するので、読む前に正規化パスをワークスペースルート内に閉じ込める。
        const realRoot = await resolveRealDir(projectRoot, realDirCache);
        const real = await fs.realpath(filePath);
        if (!isWithin(realRoot, real)) {
          debugLogger.debug(
            'skipping project loop.md that escapes the workspace',
            {
              filePath,
              resolved: real,
            },
          );
          continue;
        }
        buffer = await readBoundedTaskFile(real);
      } else {
        // Home loop.md is the user's own dotfile: a symlink is a legitimate,
        // common setup, so follow it (stat, not lstat). But require the resolved
        // target to be a regular file so a FIFO/device/dir can neither hang the
        // tick on a blocking open nor be decoded as a task list.
        // 日本語
        // ホームの loop.md はユーザー自身のドットファイルで、シンボリックリンクは正当で一般的な構成
        // なのでたどる（lstat ではなく stat）。ただし解決先は通常ファイルであることを要求し、
        // FIFO/デバイス/ディレクトリが open でティックを止めたり、タスク一覧としてデコードされたりしないようにする。
        const homeStat = await fs.stat(filePath);
        if (!homeStat.isFile()) {
          debugLogger.debug('skipping non-regular home loop.md', { filePath });
          continue;
        }
        // Same hard-link guard as the project candidate: a `nlink > 1` regular
        // file shares another inode's content (e.g. `ln ~/.ssh/id_ed25519
        // ~/.qwen/loop.md`) and would otherwise be read and fed to the model.
        // 日本語
        // プロジェクト候補と同じハードリンク対策: `nlink > 1` の通常ファイルは別の inode の内容を
        // 共有しており（例: `ln ~/.ssh/id_ed25519 ~/.qwen/loop.md`）、そのままでは読まれてモデルへ渡ってしまう。
        if (homeStat.nlink > 1) {
          debugLogger.debug('skipping hard-linked home loop.md', { filePath });
          continue;
        }
        // A home symlink IS followed, but its target must stay WITHIN $HOME:
        // otherwise `~/.qwen/loop.md -> /etc/passwd` (or `-> /dev/...`) would be
        // read and fed to the model every tick. In-home dotfile symlinks (e.g.
        // `-> ~/dotfiles/loop.md`) still resolve inside $HOME and are allowed.
        // 日本語
        // ホームのシンボリックリンクはたどるが、その先は $HOME 内にとどまらなければならない。
        // さもないと `~/.qwen/loop.md -> /etc/passwd`（や `-> /dev/...`）がティックごとに読まれて
        // モデルへ渡ってしまう。ホーム内のドットファイルへのリンク（例: `-> ~/dotfiles/loop.md`）は
        // $HOME 内に解決されるので許可される。
        const realHome = await resolveRealDir(homeDir, realDirCache);
        const real = await fs.realpath(filePath);
        if (!isWithin(realHome, real)) {
          debugLogger.debug(
            'skipping home loop.md that escapes the home directory',
            { filePath, resolved: real },
          );
          continue;
        }
        buffer = await readBoundedTaskFile(real);
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // None of these name a readable loop.md, so try the next candidate:
      // absent (ENOENT), a directory (EISDIR), a non-directory path component
      // (ENOTDIR, e.g. a stray file where `.qwen` should be), a symlink loop
      // (ELOOP, e.g. a self-referential `~/.qwen/loop.md`), or an over-long path
      // (ENAMETOOLONG). Anything else (EACCES permissions, real I/O) surfaces
      // rather than being silently swallowed.
      // 日本語
      // 以下はいずれも「読める loop.md がある」ことを示さないので、次の候補を試す:
      // 存在しない（ENOENT）、ディレクトリ（EISDIR）、パスの途中がディレクトリでない（ENOTDIR。
      // 例: `.qwen` の位置に普通のファイルがある）、シンボリックリンクのループ（ELOOP。例: 自己参照する
      // `~/.qwen/loop.md`）、パスが長すぎる（ENAMETOOLONG）。それ以外（EACCES の権限エラーや実際の I/O
      // エラー）は黙って握りつぶさず、呼び出し側へ投げる。
      // 【補足】投げられた例外は LoopTickResolver.resolve() を通って呼び出し元
      // （packages/cli/src/acp-integration/session/Session.ts、packages/cli/src/serve/hosted-loop-session.ts）へ届く。
      // dynamic モードで既知の一時的エラーなら buildTransientErrorTick() の no-op ティックに格下げされ、
      // cron モードや想定外のエラーは（絶対パスを除いた形で）エラーとして表に出る。
      if (
        code === 'ENOENT' ||
        code === 'EISDIR' ||
        code === 'ENOTDIR' ||
        code === 'ELOOP' ||
        code === 'ENAMETOOLONG'
      ) {
        continue;
      }
      throw error;
    }

    // A non-regular node (e.g. a directory where loop.md was expected) → skip.
    // 通常ファイルでないノード（loop.md の位置にあるディレクトリ等）→ スキップ。
    if (buffer === null) {
      continue;
    }

    // A whitespace-only file is not a task list; fall through to the next path.
    // Log it (like every other skip branch) so a present-but-empty loop.md is
    // distinguishable from an absent one in debug logs.
    // 日本語
    // 空白だけのファイルはタスク一覧ではないので、次のパスへ進む。他のスキップ分岐と同様にログを残し、
    // 「存在するが空の loop.md」と「存在しない loop.md」をデバッグログで区別できるようにする。
    if (buffer.toString('utf8').trim().length === 0) {
      debugLogger.debug('skipping whitespace-only loop.md', {
        source,
        filePath,
      });
      continue;
    }

    const truncated = buffer.byteLength > LOOP_TASK_FILE_MAX_BYTES;
    let content: string;
    if (truncated) {
      // Cap by bytes on a UTF-8 char boundary. First back off any trailing
      // continuation bytes (10xxxxxx) left by a mid-character cut at the cap...
      // 日本語
      // UTF-8 の文字境界でバイト上限に切り詰める。まず、上限位置で文字の途中を切ったときに残る
      // 末尾の継続バイト（10xxxxxx）を後退してとばす…
      // 【補足】UTF-8 では 1 文字が 1〜4 バイトで、先頭バイト（lead byte）が文字の長さを表し、
      // 2 バイト目以降は必ず 10xxxxxx（継続バイト）になる。日本語は通常 3 バイト/文字。
      let end = LOOP_TASK_FILE_MAX_BYTES;
      while (end > 0 && (buffer[end] & 0xc0) === 0x80) {
        end--;
      }
      // ...then drop any malformed trailing unit. `lead` is the last
      // non-continuation byte, and the back-off skipped exactly the continuation
      // bytes after it, so the trailing character is well-formed iff its declared
      // width reaches `end` exactly. A mismatch is either an INCOMPLETE lead (too
      // few continuations, `lead + width > end`) or an ORPHAN lead whose stray
      // continuations belong to nothing (`lead + width < end`) — e.g. a width
      // check that only tests `> end` keeps `c3 41 80 80 80` (orphan `c3` plus
      // stray continuations after the `41`). Drop the unit and re-check, since
      // several malformed units can stack. Each surviving orphan decodes to a
      // trailing U+FFFD the byte-length re-clamp below cannot remove, so this loop
      // is load-bearing and the re-clamp is a pure safety net.
      // 日本語
      // …次に、末尾の不正な単位を落とす。`lead` は最後の非継続バイトで、上の後退はその後ろの継続バイト
      // だけをとばしたので、末尾の文字が正しい形なのは「先頭バイトが宣言する幅がちょうど `end` に届く」
      // ときに限る。一致しない場合は、継続バイトが足りない「不完全な先頭バイト」（`lead + width > end`）か、
      // 余分な継続バイトがどこにも属さない「孤立した先頭バイト」（`lead + width < end`）のどちらか。
      // 例: `> end` だけを調べる幅チェックだと `c3 41 80 80 80`（孤立した `c3` と、`41` の後ろの
      // 余分な継続バイト）が残ってしまう。その単位を落として再チェックする（不正な単位は複数積み重なり得る）。
      // 生き残った孤立バイトはそれぞれ末尾の U+FFFD（置換文字）にデコードされ、下のバイト長による
      // 再クランプでは取り除けない。だからこのループが本質的な処理で、再クランプは純粋な安全網である。
      while (end > 0) {
        let lead = end - 1;
        while (lead >= 0 && (buffer[lead] & 0xc0) === 0x80) {
          lead--;
        }
        if (lead < 0) {
          break;
        }
        const b = buffer[lead];
        const width =
          (b & 0x80) === 0x00
            ? 1
            : (b & 0xe0) === 0xc0
              ? 2
              : (b & 0xf0) === 0xe0
                ? 3
                : (b & 0xf8) === 0xf0
                  ? 4
                  : 1; // invalid lead (0xC0/0xC1/0xF8–0xFF): treat as a 1-byte unit （不正な先頭バイト（0xC0/0xC1/0xF8–0xFF）は 1 バイトの単位として扱う）
        if (lead + width === end) {
          break; // a complete, well-formed trailing character （完全で正しい形の末尾文字）
        }
        end = lead;
      }
      content = buffer.subarray(0, end).toString('utf8');
      while (Buffer.byteLength(content, 'utf8') > LOOP_TASK_FILE_MAX_BYTES) {
        content = content.slice(0, -1);
      }
    } else {
      content = buffer.toString('utf8');
    }

    // The one happy-path trace (all other logs here are skip/failure) so oncall
    // can confirm a tick actually picked up a file. Logs the relative source
    // label and byte count, never the absolute path (which would leak the OS
    // username / dir layout into debug logs).
    // 日本語
    // 唯一の正常系ログ（ここにある他のログはすべてスキップか失敗）。ティックが実際にファイルを
    // 拾ったことを運用担当が確認できるようにする。記録するのは相対的な source ラベルとバイト数だけで、
    // 絶対パスは記録しない（OS のユーザー名やディレクトリ構成がデバッグログに漏れるため）。
    // 【注意: 実装との差異】上のスキップ分岐のデバッグログ（'skipping symlinked project loop.md' 等）は
    // filePath / resolved として絶対パスを記録している。絶対パスを避けているのはこの正常系ログだけである。
    debugLogger.debug('read loop.md', {
      source,
      bytes: buffer.byteLength,
      truncated,
    });

    return {
      status: 'found',
      path: filePath,
      source,
      content,
      truncated,
    };
  }

  // 【補足】全候補が見つからなかった。checkedPaths は確認した絶対パスの一覧（モデル向け文言には使われない）。
  return {
    status: 'missing',
    checkedPaths: candidates.map((c) => c.path),
  };
}
