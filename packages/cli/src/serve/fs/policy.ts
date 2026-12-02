/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve` のファイルシステム境界（serve/fs/）のポリシー判定を集めたもの。
// 読み書きのサイズ上限、無視ルール（.gitignore / .qwenignore）による除外、ワークスペースの信頼
// （folder trust）による書き込み禁止、バイナリ判定を、状態を持たない小さな関数として提供する。
// - 主な利用元: serve/fs/workspace-file-system.ts（オーケストレーターが各操作の前後で呼ぶ）、
//   serve/fs/index.ts 経由でルート（routes/workspace-file-read.ts・workspace-file-write.ts）など。
// - 違反時は errors.ts の FsError（file_too_large、untrusted_workspace など）を送出する。

import * as path from 'node:path';
import type { Ignore } from '@qwen-code/qwen-code-core';
import { isBinaryFile } from '@qwen-code/qwen-code-core';
import { FsError } from './errors.js';
import type { Intent, ResolvedPath } from './paths.js';

/**
 * Maximum bytes the `readText` boundary is willing to slurp before
 * delegating to the core service. Mirrors claude-code's
 * `MAX_OUTPUT_SIZE` (`src/utils/file.ts`) — large enough for
 * typical source files, small enough that an SSE replay buffer
 * doesn't fill on a single read.
 *
 * Full-snapshot reads above this cap are refused with `file_too_large`
 * rather than truncated. `readText` can serve finite-limit line windows from
 * larger files, but the default read/edit contract still needs a bounded
 * snapshot for hash stability, SSE buffering, and oldText matching. Files at
 * or below the cap honor a tighter `opts.maxBytes` as a post-decode UTF-8
 * output cap; `enforceReadSize` also supplies source-size truncation metadata.
 *
 * `edit()` uses the same constant as a hard upper bound.
 * `readBytesWindow` instead binds an fd and returns at most its explicit
 * byte window without buffering the whole file. `enforceReadBytesSize`
 * remains available to strict callers that do require a full byte snapshot.
 *
 * 日本語
 * `readText` の境界が、core のサービスに委ねる前に一度に読み込んでよい最大バイト数。claude-code の
 * `MAX_OUTPUT_SIZE`（`src/utils/file.ts`）に合わせている。典型的なソースファイルには十分大きく、
 * 1 回の読み取りで SSE のリプレイバッファが埋まらない程度には小さい。
 *
 * この上限を超える全体スナップショットの読み取りは、切り詰めではなく `file_too_large` で拒否する。
 * `readText` はより大きなファイルから有限の行数の窓（line window）を返すことはできるが、既定の
 * 読み取り/編集の約束は、ハッシュの安定性、SSE のバッファリング、oldText の照合のために上限付きの
 * スナップショットを必要とする。上限以下のファイルでは、より厳しい `opts.maxBytes` を UTF-8 デコード後の
 * 出力上限として尊重し、`enforceReadSize` は元のサイズに基づく切り詰めのメタデータも提供する。
 *
 * `edit()` は同じ定数を絶対的な上限として使う。
 * `readBytesWindow` は代わりにファイルディスクリプタ（fd）を結び付け、ファイル全体をバッファせずに、
 * 明示されたバイト窓の分だけを返す。`enforceReadBytesSize` は、完全なバイトスナップショットを本当に
 * 必要とする厳格な呼び出し側のために引き続き利用できる。
 */
export const MAX_READ_BYTES = 256 * 1024;

/**
 * Upper bound on bytes read off disk to locate a line window above
 * `MAX_READ_BYTES`.
 *
 * `MAX_READ_BYTES` caps what a read *returns*; it says nothing about what a
 * read *costs*. Line offsets address a byte stream, so `{ line: 900_000_000,
 * limit: 20 }` returns almost nothing and still walks the file from byte 0.
 * Without this cap a single query param turns into an uninterruptible
 * multi-second scan of an arbitrarily large file, and on Windows it holds a
 * read handle (opened without `FILE_SHARE_DELETE`) for that entire span,
 * blocking renames and deletes of the target.
 *
 * 8 MiB is ~25 ms at the ~300 MB/s this streams at — small enough that the
 * cost is bounded and the handle-hold window stays negligible, large enough
 * to cover the head and tail-ish regions agents actually ask for. Requests
 * past it get `file_too_large` pointing at `readBytes`, which reaches any
 * offset in O(1).
 *
 * 日本語
 * `MAX_READ_BYTES` を超えるファイルで行の窓を探すために、ディスクから読む量の上限。
 *
 * `MAX_READ_BYTES` は読み取りが *返す* 量の上限であって、読み取りの *コスト* については何も言っていない。
 * 行のオフセットはバイトストリーム上の位置を指すので、`{ line: 900_000_000, limit: 20 }` はほとんど
 * 何も返さないのに、ファイルを 0 バイト目からなめることになる。この上限が無いと、たった 1 つの
 * クエリパラメータが、任意の大きさのファイルに対する中断不能な数秒間の走査になり、Windows では
 * その間ずっと（`FILE_SHARE_DELETE` なしで開いた）読み取りハンドルを保持し、対象のリネームや削除を
 * 妨げてしまう。
 *
 * 8 MiB は、このストリーミングの速度（約 300 MB/s）で約 25 ms である。コストが限定され、ハンドルの
 * 保持時間も無視できる程度に小さく、エージェントが実際に要求する先頭付近や末尾寄りの領域をカバー
 * できる程度には大きい。これを超える要求には、任意のオフセットに O(1) で到達できる `readBytes` を
 * 案内する `file_too_large` を返す。
 */
export const MAX_TEXT_SCAN_BYTES = 8 * 1024 * 1024;

/**
 * Maximum bytes accepted by `writeText` / `edit`. Sized below the
 * `express.json({ limit: '10mb' })` middleware cap so a request
 * body that survives the parser also survives the policy gate.
 * Halving the parser cap leaves headroom for JSON envelope
 * overhead (path, encoding hints, etc.).
 *
 * 日本語
 * `writeText` / `edit` が受け付ける最大バイト数。`express.json({ limit: '10mb' })` ミドルウェアの上限より
 * 小さくしてあるので、パーサーを通過したリクエストボディはポリシーのゲートも通過する。パーサーの上限を
 * 半分にすることで、JSON の封筒（パス、エンコーディングの指定など）のオーバーヘッド分の余裕を残している。
 */
export const MAX_WRITE_BYTES = 5 * 1024 * 1024;

/**
 * Maximum bytes accepted by the binary upload write path
 * (`writeBytesAtomic`). This is a distinct binary-ingress policy, NOT an
 * increase to the agent text-write limit: text writes keep
 * `MAX_WRITE_BYTES`. Sized for screenshots, data files, and configs that a
 * user drags into the Web Shell. The daemon's upload route and the fs
 * boundary share this single constant so a request buffered under the parser
 * cap is never rejected later under a different limit.
 *
 * 日本語
 * バイナリのアップロード書き込み経路（`writeBytesAtomic`）が受け付ける最大バイト数。これはバイナリの
 * 取り込みに関する別個のポリシーであり、エージェントのテキスト書き込み上限の引き上げではない
 * （テキスト書き込みは `MAX_WRITE_BYTES` のまま）。ユーザーが Web Shell にドラッグするスクリーン
 * ショット、データファイル、設定ファイルを想定した大きさである。デーモンのアップロードルートと fs の
 * 境界はこの 1 つの定数を共有するので、パーサーの上限内でバッファされたリクエストが、後で別の上限で
 * 拒否されることはない。
 */
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

/**
 * Sample size used for content-based binary detection. Aligned with
 * `isBinaryFile` from `packages/core/src/utils/fileUtils.ts:414` so
 * the boundary and the existing tool layer agree on what counts as
 * "binary".
 *
 * 日本語
 * 内容に基づくバイナリ判定で使う標本の大きさ。`packages/core/src/utils/fileUtils.ts:414` の
 * `isBinaryFile` と揃えてあり、境界と既存のツール層が「バイナリとは何か」について一致するようにしている。
 */
export const BINARY_PROBE_BYTES = 4096;

/**
 * Result of an ignore-rule check against a resolved path. The
 * `category` field exists so audit events can distinguish
 * file-pattern vs directory-pattern matches without exposing the
 * `Ignore` class's private state.
 *
 * 日本語
 * 解決済みパスに対する無視ルールのチェック結果。`category` フィールドは、`Ignore` クラスの非公開の
 * 状態を露出させずに、監査イベントがファイルパターンとディレクトリパターンのどちらに一致したかを
 * 区別できるようにするためにある。
 */
export interface IgnoreVerdict {
  ignored: boolean;
  category?: 'file' | 'directory';
}

/**
 * Check whether `absolute` is matched by the workspace's ignore
 * rules. The check is computed against the workspace-relative
 * form of the path, matching the convention of `.gitignore` /
 * `.qwenignore` patterns.
 *
 * Returns `{ ignored: false }` when:
 *   - the path equals `boundWorkspace` (the workspace root itself
 *     can never be ignored),
 *   - the relative path escapes the workspace (caller's bug; the
 *     boundary check should have rejected first),
 *   - neither the file nor directory filter matches.
 *
 * The `kind` parameter tells the function whether the resolved
 * path is a regular file or a directory. This avoids an extra
 * `stat` call (the orchestrator already has the dirent info from
 * its `list`/`stat` step) and lets us check directory patterns
 * with the trailing slash the underlying `ignore` library expects
 * for `foo/`-style entries.
 *
 * 日本語
 * `absolute` がワークスペースの無視ルールに一致するかどうかを調べる。`.gitignore` / `.qwenignore` の
 * パターンの慣例に合わせ、パスのワークスペース相対形式に対して判定する。
 *
 * 次の場合は `{ ignored: false }` を返す:
 *   - パスが `boundWorkspace` と等しい（ワークスペースのルート自体は決して無視されない）
 *   - 相対パスがワークスペースの外に出る（呼び出し側のバグ。先に境界チェックが拒否しているはず）
 *   - ファイルフィルターにもディレクトリフィルターにも一致しない
 *
 * `kind` 引数は、解決済みパスが通常ファイルかディレクトリかを関数に伝える。これにより余分な `stat`
 * 呼び出しを避けられ（オーケストレーターは `list`/`stat` の段階でディレクトリエントリの情報を既に
 * 持っている）、下位の `ignore` ライブラリが `foo/` 形式のエントリに期待する末尾スラッシュ付きで
 * ディレクトリパターンを判定できる。
 */
export function shouldIgnore(
  absolute: ResolvedPath,
  boundWorkspace: string,
  ignore: Ignore,
  kind: 'file' | 'directory' = 'file',
): IgnoreVerdict {
  const rel = path.relative(boundWorkspace, absolute as string);
  if (rel === '' || rel.startsWith('..')) return { ignored: false };
  const fileFilter = ignore.getFileFilter();
  const dirFilter = ignore.getDirectoryFilter();
  if (kind === 'directory') {
    // `foo/` patterns require the trailing slash; `node_modules`-style
    // patterns (no slash, no extension) are added to both ignorers by
    // `Ignore.add`, so the slash-suffixed probe still hits them.
    // `foo/` 形式のパターンには末尾スラッシュが必要。`node_modules` のような（スラッシュも拡張子も
    // ない）パターンは `Ignore.add` が両方の判定器に追加するので、スラッシュ付きの問い合わせでも一致する。
    const withSlash = rel.endsWith('/') ? rel : `${rel}/`;
    if (dirFilter(withSlash)) return { ignored: true, category: 'directory' };
    if (fileFilter(rel)) return { ignored: true, category: 'file' };
    return { ignored: false };
  }
  if (fileFilter(rel)) return { ignored: true, category: 'file' };
  if (dirFilter(rel)) return { ignored: true, category: 'directory' };
  return { ignored: false };
}

/**
 * Apply the trust gate to an intent. Read-shaped intents (`read`,
 * `list`, `glob`, `stat`) always pass — remote clients debugging
 * an untrusted workspace still need to inspect state. Mutating
 * intents (`write`, `edit`, `delete`) on an untrusted workspace throw
 * `untrusted_workspace`, which routes surface as 403.
 *
 * Trust is captured at factory build (a snapshot of
 * `Config.isTrustedFolder()`); the orchestrator does not consult
 * Config per-request, so an IDE that flips trust mid-request
 * cannot split-brain a session.
 *
 * The body is an exhaustive `switch` so adding a new variant to
 * `Intent` becomes a TypeScript error
 * here — the gate must explicitly classify every intent rather
 * than silently defaulting to "allowed".
 *
 * 日本語
 * intent に信頼ゲートを適用する。読み取り系の intent（`read`、`list`、`glob`、`stat`）は常に通す —
 * 信頼されていないワークスペースをデバッグするリモートクライアントでも状態を調べる必要があるため。
 * 変更系の intent（`write`、`edit`、`delete`）は、信頼されていないワークスペースでは
 * `untrusted_workspace` を送出し、ルートはそれを 403 として返す。
 *
 * 信頼はファクトリーの構築時に取得される（`Config.isTrustedFolder()` のスナップショット）。
 * オーケストレーターはリクエストごとに Config を参照しないので、IDE がリクエストの途中で信頼を
 * 切り替えても、セッションの判断が食い違う（split-brain）ことはない。
 *
 * 本体は網羅的な `switch` になっており、`Intent` に新しい種類を追加するとここで TypeScript の
 * エラーになる — ゲートは黙って「許可」に倒すのではなく、すべての intent を明示的に分類しなければ
 * ならない。
 * 【補足】`const _exhaustive: never = intent;` は網羅性チェックの定石。すべての case を処理済みなら
 * intent の型は never に絞り込まれるが、漏れがあると never に代入できずコンパイルエラーになる。
 */
export function assertTrustedForIntent(trusted: boolean, intent: Intent): void {
  if (trusted) return;
  switch (intent) {
    case 'read':
    case 'list':
    case 'glob':
    case 'stat':
      return;
    case 'write':
    case 'edit':
    case 'delete':
      throw new FsError(
        'untrusted_workspace',
        `workspace is not trusted; ${intent} operations are forbidden`,
        {
          hint: 'mark the folder as trusted in the daemon configuration to allow writes',
        },
      );
    default: {
      const _exhaustive: never = intent;
      throw new FsError(
        'untrusted_workspace',
        `workspace is not trusted; intent "${String(_exhaustive)}" is not classified`,
        {
          hint: 'unknown intent reached the trust gate; classify it in policy.ts',
        },
      );
    }
  }
}

/** Outcome of a read-size enforcement check. （読み取りサイズの上限チェックの結果） */
export interface ReadSizeOutcome {
  /** Number of bytes the caller should read. （呼び出し側が読むべきバイト数） */
  bytesToRead: number;
  /** True iff the file is larger than the cap and content was truncated. （ファイルが上限より大きく内容が切り詰められた場合に限り true） */
  truncated: boolean;
}

/**
 * Decide how many bytes a `readText` call should return given the
 * file's actual size and the caller's optional tighter cap.
 *
 * **Note**: this helper is the *soft* truncation gate that fires
 * when `opts.maxBytes < fileSize <= MAX_READ_BYTES`. It runs only
 * on the full-snapshot path: unbounded files above `MAX_READ_BYTES`
 * are rejected before this helper, while finite line windows use
 * the separate streaming path. Within the full-snapshot cap the caller
 * can opt into a tighter byte ceiling via `opts.maxBytes`, and we
 * surface that truncation via `truncated: true` rather than throwing —
 * operators want to see a partial config file rather than an opaque
 * error when they explicitly opted in to a smaller window.
 *
 * 日本語
 * ファイルの実サイズと呼び出し側の任意のより厳しい上限から、`readText` 呼び出しが返すべきバイト数を決める。
 *
 * **注意**: このヘルパーは `opts.maxBytes < fileSize <= MAX_READ_BYTES` のときに働く *ソフトな* 切り詰めの
 * ゲートである。全体スナップショットの経路でのみ動作する: `MAX_READ_BYTES` を超える無制限のファイルは
 * このヘルパーより前に拒否され、有限の行の窓は別のストリーミング経路を使う。全体スナップショットの上限内
 * では、呼び出し側は `opts.maxBytes` でより厳しいバイト上限を選べ、その切り詰めは例外ではなく
 * `truncated: true` で知らせる — より小さな窓を明示的に選んだ運用者は、中身の分からないエラーよりも
 * 設定ファイルの一部を見たいからである。
 */
export function enforceReadSize(
  fileBytes: number,
  maxBytes: number = MAX_READ_BYTES,
): ReadSizeOutcome {
  if (fileBytes <= maxBytes) {
    return { bytesToRead: fileBytes, truncated: false };
  }
  return { bytesToRead: maxBytes, truncated: true };
}

/**
 * Throw `file_too_large` if `bytes` exceeds the write cap. Used by
 * `writeText` and `edit`, which (unlike text reads) cannot silently
 * truncate without corrupting the file.
 *
 * 日本語
 * `bytes` が書き込み上限を超えたら `file_too_large` を送出する。`writeText` と `edit` で使う。
 * これらは（テキストの読み取りと違って）ファイルを壊さずに黙って切り詰めることができないため。
 */
export function enforceWriteSize(
  bytes: number,
  maxBytes: number = MAX_WRITE_BYTES,
): void {
  if (bytes > maxBytes) {
    throw new FsError(
      'file_too_large',
      `payload of ${bytes} bytes exceeds write limit of ${maxBytes} bytes`,
      {
        hint: 'split the write into smaller chunks or raise the daemon limit',
      },
    );
  }
}

/**
 * Throw `file_too_large` when a strict full-byte-snapshot caller exceeds the
 * hard `MAX_READ_BYTES` cap. The production `readBytesWindow` path does not
 * use this helper: it reads an explicit bounded window from an opened handle,
 * so a multi-GB file never requires a multi-GB allocation.
 *
 * Soft window-read (`opts.maxBytes` truncation) is NOT this
 * function's job. Mixing a bounded window contract into this strict
 * full-snapshot gate would make the helper's safety guarantee ambiguous.
 *
 * 日本語
 * 完全なバイトスナップショットを必要とする厳格な呼び出し側が、`MAX_READ_BYTES` の絶対上限を超えたら
 * `file_too_large` を送出する。本番の `readBytesWindow` 経路はこのヘルパーを使わない: 開いたハンドルから
 * 明示された上限付きの窓を読むので、数 GB のファイルでも数 GB のメモリ確保は不要である。
 *
 * ソフトな窓読み取り（`opts.maxBytes` による切り詰め）はこの関数の仕事では *ない*。上限付きの窓の約束を
 * この厳格な全体スナップショット用のゲートに混ぜると、ヘルパーの安全保証が曖昧になってしまう。
 */
export function enforceReadBytesSize(fileBytes: number): void {
  if (fileBytes > MAX_READ_BYTES) {
    throw new FsError(
      'file_too_large',
      `file of ${fileBytes} bytes exceeds read limit of ${MAX_READ_BYTES} bytes`,
      {
        hint: 'use an explicit bounded readBytesWindow request for large files',
      },
    );
  }
}

/**
 * Decide whether a path is binary using the existing core helper.
 * Wrapping it here lets PR 18 callers keep a single `policy.ts`
 * import surface and lets future tweaks (e.g. extension allow-list)
 * land without touching the orchestrator.
 *
 * 日本語
 * 既存の core のヘルパーを使ってパスがバイナリかどうかを判定する。ここで包んでおくことで、PR 18 の
 * 呼び出し側は `policy.ts` という単一の import 窓口を維持でき、将来の調整（例: 拡張子の許可リスト）も
 * オーケストレーターに触れずに入れられる。
 */
export async function detectBinary(filePath: ResolvedPath): Promise<boolean> {
  return isBinaryFile(filePath as string);
}
