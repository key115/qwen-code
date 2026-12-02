/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve` デーモンのファイル操作境界（WorkspaceFileSystem）のローカル実装。
// HTTP ルート / ACP ブリッジからのファイル読み書き要求を、すべてここで
//   1. ワークスペース内へのパス解決（paths.ts の resolveWithinWorkspace）
//   2. 信頼（trusted folder）チェックとサイズ上限（policy.ts）
//   3. シンボリックリンク差し替え・TOCTOU（検査と使用の間の競合）対策
//   4. tmp ファイル + rename によるアトミック書き込みと、パス単位の排他ロック（PathMutexRegistry）
//   5. 監査イベント（audit.ts の fs.access / fs.denied）の発行
// を通して実行する。
// 主な利用者: packages/cli/src/serve/server/fs-factory.ts（createWorkspaceFileSystemFactory で生成）、
// packages/cli/src/serve/acp-http/dispatch.ts（fsFactory.forRequest() で HTTP ルートごとに取得）、
// packages/cli/src/serve/bridge-file-system-adapter.ts（エージェントの組み込みツールの読み書き）。
// SSH リモート版は ssh-workspace-file-system.ts にあり、ここの型やヘルパーを再利用する。

import { createHash, randomBytes } from 'node:crypto';
import { constants as fsConstants, promises as fsp } from 'node:fs';
import * as path from 'node:path';
import { glob as globAsync } from 'glob';
// `StandardFileSystemService` is constructed and `loadIgnoreRules` is
// invoked at runtime — they MUST stay as value imports. The eslint
// auto-fix in commit 7b0db4c3a hoisted the whole block to `import type`
// (because the same line referenced the `Ignore` and `WriteTextFileOptions`
// types), which silently erased the value bindings and broke the runtime
// + 31 tests post-commit. The inline `type` modifiers below tell the
// `consistent-type-imports` rule per-symbol intent so future autofixes
// don't repeat the regression.
//
// 日本語
// `StandardFileSystemService` は実行時にインスタンス化され、`loadIgnoreRules` も実行時に
// 呼ばれるため、必ず「値としての import」のままにしておくこと。コミット 7b0db4c3a の
// eslint 自動修正は、同じ行が `Ignore` 型と `WriteTextFileOptions` 型を参照していたために
// ブロック全体を `import type` に引き上げてしまい、値の束縛が黙って消えて実行時処理と
// 31 件のテストが壊れた。下の各シンボルに付けたインラインの `type` 修飾子は、
// `consistent-type-imports` ルールにシンボル単位の意図を伝え、将来の自動修正で同じ退行が
// 起きないようにするためのもの。
// 【補足】TypeScript の `import type` はコンパイル後に完全に消える（Java の import と違い、
// 型だけの import は実行時に存在しない）。値まで `import type` にすると実行時に undefined になる。

import {
  CursorNotAtLineBoundaryError,
  LargeNonUtf8TextError,
  StandardFileSystemService,
  TextScanBudgetExceededError,
  decodeBufferWithEncodingInfoAsync,
  detectLineEnding,
  encodeTextFileContentAsync,
  isUtf8CompatibleEncoding,
  loadIgnoreRules,
  isWithinRoot,
  type Ignore,
  type WriteTextFileOptions,
} from '@qwen-code/qwen-code-core';
import type { BridgeEvent } from '@qwen-code/acp-bridge/eventBus';
import type { WorkspaceGenerationGuard } from '../workspace-registry.js';
import {
  type AuditContext,
  type AuditPublisher,
  createAuditPublisher,
} from './audit.js';
import {
  FsError,
  isFsError,
  wrapAsFsError,
  type FsErrorKind,
} from './errors.js';
import {
  assertCursorMatchesFile,
  decodeTextCursor,
  encodeTextCursor,
} from './text-cursor.js';
import {
  canonicalizeWorkspaces,
  hasSuspiciousPathPattern,
  resolveWithinWorkspace,
  type Intent,
  type ResolvedPath,
} from './paths.js';
import {
  BINARY_PROBE_BYTES,
  MAX_READ_BYTES,
  MAX_TEXT_SCAN_BYTES,
  MAX_UPLOAD_BYTES,
  assertTrustedForIntent,
  enforceReadSize,
  enforceWriteSize,
  shouldIgnore,
  type IgnoreVerdict,
} from './policy.js';
import { PathMutexRegistry } from './path-mutex-registry.js';

/**
 * Stat snapshot returned by `WorkspaceFileSystem.stat`. We
 * deliberately avoid passing through `fs.Stats` directly — the
 * boundary should not leak Node-specific bigint quirks or
 * platform-specific fields to SDK consumers.
 *
 * 日本語
 * `WorkspaceFileSystem.stat` が返す stat のスナップショット。あえて `fs.Stats` を
 * そのまま渡さない — 境界の外（SDK 利用者）に、Node 固有の bigint の癖や
 * プラットフォーム固有のフィールドを漏らすべきではないため。
 */
export interface FsStat {
  kind: 'file' | 'directory' | 'symlink' | 'other';
  sizeBytes: number;
  modifiedMs: number;
}

/** Directory listing entry from `WorkspaceFileSystem.list`. （`WorkspaceFileSystem.list` が返すディレクトリ一覧の 1 エントリ） */
export interface FsEntry {
  name: string;
  // 【補足】`'file' | 'directory' | ...` は文字列リテラルのユニオン型。Java の enum に近いが、
  // 実体はただの文字列で、それ以外の値はコンパイル時に弾かれる。
  kind: 'file' | 'directory' | 'symlink' | 'other';
  /** True iff the entry matched a `.gitignore`/`.qwenignore` rule. （`.gitignore`/`.qwenignore` のルールに一致した場合に限り true） */
  ignored: boolean;
}

/** Metadata side-channel returned alongside `readText` content. （`readText` の本文と一緒に返されるメタデータ） */
// 【補足】encoding/bom/lineEnding は、後で書き戻す際に元の形式（エンコーディング・BOM・改行コード）を
// 保つために使われる（writeTextAtomic の mergeWriteMeta 参照）。hash は楽観的並行性制御
// （optimistic concurrency）のトークンで、`replace` 書き込み時の expectedHash として返送される。
export interface ReadMeta {
  encoding?: string;
  bom?: boolean;
  lineEnding: 'crlf' | 'lf';
  sizeBytes?: number;
  hash?: ContentHash;
  truncated?: boolean;
  matchedIgnore?: 'file' | 'directory';
  originalLineCount?: number;
  /**
   * Resume token for the next page. Present only when content remains *and* a
   * file byte offset is derivable — a non-UTF-8 snapshot read has more to give
   * but cannot be paged by byte, which is why `hasMore` is a separate field
   * rather than a restatement of this one.
   *
   * 日本語
   * 次ページ用の再開トークン。内容がまだ残っており、*かつ* ファイル上のバイトオフセットが
   * 導出できる場合にのみ設定される。非 UTF-8 のスナップショット読み取りは続きがあっても
   * バイト単位でページングできないため、`hasMore` はこのフィールドの言い換えではなく
   * 別フィールドになっている。
   */
  nextCursor?: string;
  /** Whether content remains beyond what was returned, for any reason. （理由を問わず、返した範囲の先に内容が残っているか） */
  hasMore?: boolean;
}

/**
 * Above `MAX_READ_BYTES` at least one of these must be set. Any of them is
 * the caller stating it accepts partial content, which is all the streamed
 * path returns; with none of them the read is refused rather than silently
 * handing back a truncated "whole file". Which one is set does not affect
 * cost — that is bounded by `MAX_TEXT_SCAN_BYTES`.
 *
 * 日本語
 * ファイルが `MAX_READ_BYTES` を超える場合、以下のいずれか 1 つ以上を指定しなければならない。
 * どれを指定しても「部分的な内容で構わない」という呼び出し側の意思表示になり、ストリーム
 * 経路はまさに部分内容しか返さない。どれも指定しなければ、切り詰めた内容を黙って
 * 「ファイル全体」として返すのではなく読み取りを拒否する。どれを指定したかはコストに
 * 影響しない — コストは `MAX_TEXT_SCAN_BYTES` で上限が決まる。
 */
export interface ReadTextOptions {
  /** Returned-byte cap in [1, MAX_READ_BYTES]; defaults to MAX_READ_BYTES. （返すバイト数の上限。範囲は [1, MAX_READ_BYTES]、既定値は MAX_READ_BYTES） */
  maxBytes?: number;
  /**
   * Opaque resume token from a previous read's `meta.nextCursor`. Mutually
   * exclusive with `line` — both name a starting point. Reaches any offset in
   * O(1), where `line` must scan from byte 0.
   *
   * 日本語
   * 前回の読み取りの `meta.nextCursor` で得た不透明な再開トークン。`line` とは排他 —
   * どちらも開始位置を指定するものだから。`line` は 0 バイト目から走査が必要なのに対し、
   * カーソルは任意のオフセットに O(1) で到達できる。
   */
  cursor?: string;
  /**
   * 1-based starting line for partial reads. `1` returns the file
   * from its first line. The boundary converts to the 0-based slice
   * index `readFileWithLineAndLimit` expects internally; SDK
   * consumers don't need to adjust. Undefined starts from the
   * beginning; non-positive or non-integral values are rejected.
   *
   * 日本語
   * 部分読み取りの開始行（1 始まり）。`1` はファイルの先頭行から返す。境界層の内部で
   * `readFileWithLineAndLimit` が期待する 0 始まりのスライス位置に変換するので、SDK 利用者が
   * 調整する必要はない。未指定なら先頭から。0 以下や整数でない値は拒否される。
   */
  line?: number;
  /** Maximum number of lines to return. （返す最大行数） */
  limit?: number;
}

// 【補足】list() のオプション。includeIgnored が false（既定）なら ignore 対象は結果から除外される。
export interface ListOptions {
  /** When true, ignored entries are returned with `ignored: true` rather than dropped. （true の場合、ignore 対象のエントリを捨てずに `ignored: true` 付きで返す） */
  includeIgnored?: boolean;
  /** Stop after this many returned entries have been collected. （返すエントリがこの数に達したら打ち切る） */
  maxEntries?: number;
}

// 【補足】glob() のオプション。cwd は解決済みパス（ResolvedPath）でなければならず、
// 未指定ならプライマリワークスペースが基点になる。
export interface GlobOptions {
  cwd?: ResolvedPath;
  includeIgnored?: boolean;
  maxResults?: number;
}

// 【補足】テンプレートリテラル型。`'sha256:'` で始まる任意の文字列だけを許す型で、
// 例えば `'sha256:abc...'` は OK、`'md5:...'` はコンパイルエラーになる（Java にはない仕組み）。
export type ContentHash = `sha256:${string}`;

export interface ReadBytesOptions {
  /** Zero-based byte offset. （0 始まりのバイトオフセット） */
  offset?: number;
  /** Maximum bytes to return; defaults to MAX_READ_BYTES. （返す最大バイト数。既定値は MAX_READ_BYTES） */
  maxBytes?: number;
}

// 【補足】readBytesWindow() の結果。sizeBytes はファイル全体のサイズ、returnedBytes は今回返した量。
export interface ReadBytesOutcome {
  buffer: Buffer;
  sizeBytes: number;
  returnedBytes: number;
  offset: number;
  truncated: boolean;
  /** Present only when the returned window covers the whole file. （返した範囲がファイル全体を覆う場合にのみ設定される） */
  hash?: ContentHash;
}

/**
 * Atomic write modes.
 *
 *   - `'create'`   — fails with `file_already_exists` if the target exists.
 *   - `'replace'`  — requires `expectedHash`; fails with `hash_mismatch` if
 *                    the on-disk hash doesn't match (optimistic concurrency).
 *   - `'overwrite'` — unconditional create-or-overwrite, no hash check. Used
 *                     by callers whose protocol has no client-side hash
 *                     (e.g. ACP `WriteTextFileRequest` has only
 *                     `{path, content, sessionId}`). Still goes through the
 *                     atomic tmp+rename + mode-preservation path so a
 *                     `0o600` secret edit does NOT downgrade to umask-default
 *                     and a SIGKILL mid-write does NOT truncate the target.
 *
 * 日本語
 * アトミック書き込みのモード。
 *
 *   - `'create'`    — 対象が既に存在すれば `file_already_exists` で失敗する。
 *   - `'replace'`   — `expectedHash` が必須。ディスク上のハッシュが一致しなければ
 *                     `hash_mismatch` で失敗する（楽観的並行性制御）。
 *   - `'overwrite'` — ハッシュ確認なしの無条件な作成または上書き。クライアント側ハッシュを
 *                     持たないプロトコルの呼び出し元が使う（例: ACP の `WriteTextFileRequest` は
 *                     `{path, content, sessionId}` しか持たない）。それでも tmp+rename による
 *                     アトミック書き込みとモード保持の経路を通るので、`0o600` の秘密ファイルを
 *                     編集しても umask 既定のモードに格下げされず、書き込み途中に SIGKILL されても
 *                     対象ファイルが途中で切り詰められることはない。
 */
export type WriteMode = 'create' | 'replace' | 'overwrite';

/**
 * Subset of `WriteMode` that `writeTextAtomic` accepts. `'overwrite'`
 * is intentionally excluded: the helper underneath
 * (`atomicWriteTextResolvedFile`) supports it for the `writeTextOverwrite`
 * method, but `writeTextAtomic`'s `existingMeta`-detection +
 * `created`-derivation branches assume 'create' | 'replace' shape.
 * Narrowing here prevents callers from writing
 * `writeTextAtomic(p, c, {mode: 'overwrite'})` and hitting the runtime
 * `parse_error` from `validateWriteTextAtomicOptions` — TypeScript
 * catches it at compile time and points at the right alternative
 * (`writeTextOverwrite`).
 *
 * 日本語
 * `writeTextAtomic` が受け付ける `WriteMode` の部分集合。`'overwrite'` は意図的に除外している。
 * 下層のヘルパー（`atomicWriteTextResolvedFile`）は `writeTextOverwrite` メソッドのために
 * それをサポートしているが、`writeTextAtomic` の `existingMeta` 検出と `created` 導出の
 * 分岐は 'create' | 'replace' の形を前提としている。ここで型を絞ることで、呼び出し側が
 * `writeTextAtomic(p, c, {mode: 'overwrite'})` と書いて `validateWriteTextAtomicOptions` の
 * 実行時 `parse_error` に当たるのを防ぐ — TypeScript がコンパイル時に検出し、正しい代替
 * （`writeTextOverwrite`）を示してくれる。
 * 【補足】`Exclude<T, U>` はユニオン型 T から U を取り除く組み込みのユーティリティ型。
 */
export type AtomicWriteMode = Exclude<WriteMode, 'overwrite'>;

/**
 * Mode policy for NEW files created by text writes
 * (`writeTextAtomic` / `writeTextOverwrite` / `edit` / `editAtomic`
 * and the same-host built-in-tool write route).
 *
 *   - `'owner'` (default) — owner-only `0o600`, independent of the
 *     daemon's umask. This is the long-standing fail-closed posture:
 *     a fresh agent-created file is never world/group readable by
 *     accident, regardless of how permissive the process umask is.
 *   - `'system'` — the standard POSIX `0o666 & ~umask` handling, so
 *     agent-created files follow the daemon process's umask like any
 *     other process on the machine (e.g. `0664` under `umask 0002`).
 *     Operators running the daemon under a supervisor that sets
 *     `UMask=` (systemd drop-ins, containers) can opt in via
 *     `QWEN_SERVE_NEW_FILE_MODE=system`.
 *
 * Existing-file mode preservation is unaffected by either policy —
 * editing a `0600` secret keeps it `0600`, an executable keeps `+x`.
 * Binary uploads (`writeBytesAtomic`) always create at `0o600`
 * regardless of this policy.
 *
 * 日本語
 * テキスト書き込み（`writeTextAtomic` / `writeTextOverwrite` / `edit` / `editAtomic`、
 * および同一ホストの組み込みツール書き込み経路）で「新規作成される」ファイルのモード方針。
 *
 *   - `'owner'`（既定）— デーモンの umask に関係なく所有者のみの `0o600`。従来からの
 *     フェイルクローズ（fail-closed）な姿勢で、プロセスの umask がどれだけ緩くても、
 *     エージェントが新規作成したファイルが誤って他ユーザー/グループから読めることはない。
 *   - `'system'` — 標準的な POSIX の `0o666 & ~umask` 処理。エージェントが作るファイルも
 *     マシン上の他プロセスと同様にデーモンの umask に従う（例: `umask 0002` なら `0664`）。
 *     `UMask=` を設定するスーパーバイザー（systemd のドロップイン、コンテナ）配下で動かす
 *     運用者は `QWEN_SERVE_NEW_FILE_MODE=system` でオプトインできる。
 *
 * 既存ファイルのモード保持はどちらの方針でも影響を受けない — `0600` の秘密ファイルを
 * 編集しても `0600` のまま、実行可能ファイルは `+x` のまま。バイナリアップロード
 * （`writeBytesAtomic`）はこの方針に関係なく常に `0o600` で作成される。
 */
export type NewFileModePolicy = 'owner' | 'system';

/** Owner-only mode bits applied to new files under the default policy. （既定方針で新規ファイルに適用される、所有者のみのモードビット） */
export const OWNER_ONLY_NEW_FILE_MODE = 0o600;

/**
 * Resolve the mode bits for a NEW file under the given policy.
 * `umask` is read lazily only when the `system` policy consumes it; the
 * default `owner` policy never touches the process umask. Tests pass an
 * explicit value to stay deterministic without mutating process state.
 *
 * 日本語
 * 指定された方針の下で、新規ファイルのモードビットを決定する。`umask` は `system` 方針が
 * 必要とするときだけ遅延して読まれ、既定の `owner` 方針ではプロセスの umask に一切触れない。
 * テストは明示的な値を渡すことで、プロセス状態を変更せずに決定的な結果を得る。
 * 【補足】例: umask=0o022 なら 0o666 & ~0o022 = 0o644。
 */
export function resolveNewFileModeBits(
  policy: NewFileModePolicy,
  umask?: number,
): number {
  return policy === 'system'
    ? 0o666 & ~(umask ?? process.umask())
    : OWNER_ONLY_NEW_FILE_MODE;
}

// 【補足】writeTextAtomic() のオプション。WriteTextFileOptions（core 側。bom/encoding など）を継承し、
// 書き込みモードと楽観的ロック用の expectedHash、改行コード指定を追加する。
export interface WriteTextAtomicOptions extends WriteTextFileOptions {
  mode: AtomicWriteMode;
  expectedHash?: ContentHash;
  lineEnding?: 'crlf' | 'lf';
}

// 【補足】書き込み結果。created は新規作成か既存置き換えか、hash/meta は書き込み後の状態で、
// クライアントは次回の replace 書き込みでこの hash を expectedHash として使える。
export interface WriteTextAtomicOutcome {
  created: boolean;
  sizeBytes: number;
  hash: ContentHash;
  meta: ReadMeta;
}

export interface WriteOutcome {
  writtenBytes: number;
  hash?: ContentHash;
  meta?: ReadMeta;
}

// 【補足】リクエスト単位のコンテキスト。AuditContext（route・クライアント ID など）を継承し、
// 監査イベントに「誰が・どのルートから」操作したかを記録するために使う。
export interface RequestContext extends AuditContext {
  /** Mostly redundant with `originatorClientId`; kept for forward-compat with future ACP fields. （`originatorClientId` とほぼ重複するが、将来の ACP フィールドとの前方互換のために残している） */
  ownerSessionId?: string;
}

/** Host-only write input after the bridge adapter validates tool provenance. （ブリッジアダプターがツールの出所を検証した後の、同一ホスト専用の書き込み入力） */
// 【補足】bridge-file-system-adapter.ts から writeSameHostToolText() に渡される。path は未解決の生パス。
export interface SameHostToolTextWriteRequest {
  path: string;
  content: string;
  meta?: {
    bom?: boolean;
    encoding?: string;
    lineEnding?: 'crlf' | 'lf';
  };
}

/**
 * Public boundary type. Routes consume this via the
 * factory's `forRequest(ctx)` so audit context is automatically
 * threaded through every operation.
 *
 * 日本語
 * 公開境界の型。ルートはファクトリの `forRequest(ctx)` 経由でこれを使うので、監査コンテキストは
 * すべての操作に自動的に引き渡される。
 * 【補足】使い方の基本は「resolve() で生パスを ResolvedPath に変換 → その ResolvedPath を
 * stat/readText/writeTextAtomic などに渡す」。ResolvedPath はブランド型（paths.ts）で、
 * resolve() を通さない文字列はコンパイル時に渡せない。末尾が `?` のメソッドは
 * オプショナルで、SSH 版など一部の実装には存在しない。
 */
export interface WorkspaceFileSystem {
  /** Permanent regular-file deletion; absent on SSH/custom factories. （通常ファイルの完全削除。SSH/カスタムのファクトリには存在しない） */
  deleteFile?(input: string): Promise<ResolvedPath>;
  resolve(input: string, intent: Intent): Promise<ResolvedPath>;
  stat(p: ResolvedPath): Promise<FsStat>;
  readText(
    p: ResolvedPath,
    opts?: ReadTextOptions,
  ): Promise<{ content: string; meta: ReadMeta }>;
  readBytes(p: ResolvedPath, opts?: ReadBytesOptions): Promise<Buffer>;
  readBytesWindow(
    p: ResolvedPath,
    opts?: ReadBytesOptions,
  ): Promise<ReadBytesOutcome>;
  list(p: ResolvedPath, opts?: ListOptions): Promise<FsEntry[]>;
  glob(
    pattern: string,
    opts?: GlobOptions,
  ): Promise<ResolvedPath[] & { truncated?: boolean }>;
  writeTextAtomic(
    p: ResolvedPath,
    content: string,
    opts: WriteTextAtomicOptions,
  ): Promise<WriteTextAtomicOutcome>;
  /**
   * Unconditional create-or-overwrite (no `expectedHash` gate). Atomic
   * temp+rename with target-mode preservation: a `0o600` secret survives
   * the edit at `0o600`. New files are created under the factory's
   * `NewFileModePolicy` — `0o600` by default, or the umask-derived
   * `0o666 & ~umask` under `'system'`. Used by protocols whose wire
   * format carries no client-side hash — e.g. ACP `WriteTextFileRequest`
   * is just `{path, content, sessionId}` so the CAS-gated
   * `writeTextAtomic` doesn't fit.
   *
   * Symlinks at the target are rejected (`symlink_escape`) consistent
   * with `writeTextAtomic` and HTTP `POST /file`.
   *
   * 日本語
   * 無条件の作成または上書き（`expectedHash` によるゲートなし）。対象のモードを保持する
   * tmp+rename のアトミック書き込みで、`0o600` の秘密ファイルは編集後も `0o600` のまま。
   * 新規ファイルはファクトリの `NewFileModePolicy` に従って作成される — 既定は `0o600`、
   * `'system'` なら umask 由来の `0o666 & ~umask`。ワイヤ形式にクライアント側ハッシュを
   * 持たないプロトコルが使う — 例えば ACP の `WriteTextFileRequest` は
   * `{path, content, sessionId}` だけなので、CAS（比較して交換）でゲートされた
   * `writeTextAtomic` は合わない。
   *
   * 対象位置のシンボリックリンクは、`writeTextAtomic` や HTTP `POST /file` と同様に
   * 拒否される（`symlink_escape`）。
   */
  writeTextOverwrite(
    p: ResolvedPath,
    content: string,
    opts?: WriteTextFileOptions,
  ): Promise<WriteTextAtomicOutcome>;
  writeText(
    p: ResolvedPath,
    content: string,
    opts?: WriteTextFileOptions,
  ): Promise<void>;
  edit(
    p: ResolvedPath,
    oldText: string,
    newText: string,
    opts?: { expectedHash?: ContentHash },
  ): Promise<WriteOutcome>;
  editAtomic(
    p: ResolvedPath,
    oldText: string,
    newText: string,
    opts: { expectedHash: ContentHash },
  ): Promise<WriteOutcome>;
  /**
   * Single-purpose no-clobber binary create. Writes `data` atomically
   * (temp + publish) at `p`; it cannot modify or replace existing file
   * content. An existing target (including a final-component symlink)
   * throws `file_already_exists` (`symlink_escape` for a symlink). The
   * caller is responsible for choosing a free name; the upload route owns
   * the numbered-candidate policy; the collision is expected control flow
   * there and emits no `fs.denied` audit event. `data` is size-checked
   * against `MAX_UPLOAD_BYTES` here — the binary-ingress policy, NOT the
   * `MAX_WRITE_BYTES` text default. Trust and generation guards are enforced
   * at entry, inside the path lock, and at the final publish checkpoint.
   * New files are created at `0o600`.
   *
   * 日本語
   * 単一目的の「上書きしない（no-clobber）」バイナリ作成。`data` を `p` にアトミックに
   * （tmp + 公開）書き込む。既存ファイルの内容を変更・置換することはできない。対象が既に
   * 存在すれば（末尾要素のシンボリックリンクも含む）`file_already_exists`（シンボリックリンクなら
   * `symlink_escape`）を投げる。空き名の選択は呼び出し側の責任で、連番候補の方針はアップロード
   * ルートが持つ。そこでは衝突は想定された制御フローなので `fs.denied` 監査イベントは出さない。
   * `data` のサイズはここで `MAX_UPLOAD_BYTES`（バイナリ流入の方針。テキストの既定値
   * `MAX_WRITE_BYTES` ではない）に対して検査される。信頼とジェネレーションのガードは、入口、
   * パスロック内、最終公開のチェックポイントの 3 か所で強制される。新規ファイルは `0o600` で作られる。
   */
  writeBytesAtomic(
    p: ResolvedPath,
    data: Buffer,
  ): Promise<{ sizeBytes: number; hash: ContentHash }>;
  /**
   * Create a directory at `p` (already resolved within the workspace).
   * `recursive: true` also creates missing intermediate components; every
   * created component is re-checked with `lstat` right after `mkdir` and
   * each parent is re-checked before the next `mkdir`, so a symlink
   * swapped in mid-creation is rejected (`symlink_escape`) rather than
   * followed. An existing directory is left untouched; an existing
   * non-directory or symlink at `p` is rejected. Directories are created
   * at `0o755` (modulo the process umask).
   *
   * 日本語
   * `p`（ワークスペース内に解決済み）にディレクトリを作成する。`recursive: true` なら不足する
   * 中間要素も作成する。作成した各要素は `mkdir` 直後に `lstat` で再検査し、次の `mkdir` の前に
   * 各親も再検査するので、作成途中に差し替えられたシンボリックリンクは辿らずに拒否する
   * （`symlink_escape`）。既存のディレクトリはそのまま残し、`p` に既存の非ディレクトリや
   * シンボリックリンクがあれば拒否する。ディレクトリは `0o755`（プロセスの umask 適用後）で作られる。
   */
  mkdir(p: ResolvedPath, opts?: { recursive?: boolean }): Promise<void>;
  /** Create one new directory under an existing parent; local factories only. （既存の親の下に新しいディレクトリを 1 つ作成する。ローカルのファクトリのみ） */
  createDirectory?(input: string): Promise<ResolvedPath>;
  /** Permanently remove a local directory and its contents. （ローカルのディレクトリとその中身を完全に削除する） */
  deleteDirectory?(input: string): Promise<ResolvedPath>;
}

/**
 * Per-process factory. Build once at `createServeApp` boot, call
 * `forRequest` per HTTP route invocation.
 *
 * 日本語
 * プロセス単位のファクトリ。`createServeApp` の起動時に 1 度だけ構築し、HTTP ルートの
 * 呼び出しごとに `forRequest` を呼ぶ。
 */
export interface WorkspaceFileSystemFactory {
  // 【補足】`import('...').SshWorkspace` はインライン型 import。ファイル先頭に import 文を
  // 書かずに型だけ参照する構文。SSH 版ファクトリ（ssh-workspace-file-system.ts）のみが設定する。
  readonly sshWorkspace?: import('@qwen-code/qwen-code-core/services/ssh-workspace.js').SshWorkspace;
  forRequest(ctx: RequestContext): WorkspaceFileSystem;
  // 【補足】書き込み可能か（ジェネレーションが開いていて、かつ信頼済みフォルダか）を事前確認する。
  assertCanWrite(): void;
  /** Optional so existing custom factories remain workspace-only by default. （既存のカスタムファクトリが既定でワークスペース限定のままでいられるようオプショナルにしている） */
  // 【補足】エージェントの組み込みツール（write_file など）が、同一ホスト上でワークスペース外の
  // 絶対パスにも書けるようにする経路。bridge-file-system-adapter.ts から呼ばれる。
  writeSameHostToolText?(
    ctx: RequestContext,
    request: SameHostToolTextWriteRequest,
  ): Promise<void>;
}

// 【補足】ファクトリ生成時の依存関係（DI 用のパラメータオブジェクト）。
// 本番では packages/cli/src/serve/server/fs-factory.ts が組み立てる。
export interface CreateWorkspaceFileSystemFactoryDeps {
  /** Canonical workspace roots; index 0 is the primary cwd. （正規化済みのワークスペースルート。インデックス 0 がプライマリの cwd） */
  boundWorkspaces: readonly string[];
  /** Snapshot of `Config.isTrustedFolder()` at boot. （起動時点の `Config.isTrustedFolder()` のスナップショット） */
  trusted: boolean;
  /** Bridge-bound publisher into `EventBus.publish`. （ブリッジに束縛された `EventBus.publish` への発行関数） */
  emit: (event: BridgeEvent) => void;
  /**
   * Override the default ignore loader. Tests pass a fixed `Ignore`
   * to avoid filesystem coupling; production lets the factory build
   * one per workspace via `loadIgnoreRules`.
   *
   * 日本語
   * 既定の ignore ローダーを上書きする。テストはファイルシステムへの依存を避けるため固定の
   * `Ignore` を渡し、本番ではファクトリが `loadIgnoreRules` でワークスペースごとに構築する。
   */
  ignore?: Ignore;
  /** Override audit raw-path mode. Defaults to env `QWEN_AUDIT_RAW_PATHS=1`. （監査の生パス記録モードを上書きする。既定は環境変数 `QWEN_AUDIT_RAW_PATHS=1`） */
  includeRawPaths?: boolean;
  /** Custom AI ignore files from context.fileFiltering.customIgnoreFiles. （context.fileFiltering.customIgnoreFiles で指定された独自の AI 用 ignore ファイル） */
  customIgnoreFiles?: string[];
  /** Optional shared write-lock registry for multiple daemon entrypoints. （複数のデーモン入口で共有する書き込みロックのレジストリ。任意） */
  pathLocks?: PathMutexRegistry;
  /** Runtime-generation guard checked at mutation commit points. （変更操作のコミット地点で確認されるランタイム・ジェネレーションのガード） */
  // 【補足】ワークスペースのランタイムが閉じられた（ドレイン・削除された）後に古いリクエストが
  // 書き込むのを防ぐ。`Pick<T, 'assertOpen'>` は T から assertOpen だけを取り出した型。
  generationGuard?: Pick<WorkspaceGenerationGuard, 'assertOpen'>;
  /**
   * Mode policy for NEW files created by text writes. Defaults to
   * `'owner'` (`0o600`, umask-independent). `'system'` follows the
   * daemon process's umask (`0o666 & ~umask`). Production wiring
   * derives this from `QWEN_SERVE_NEW_FILE_MODE`; see
   * `NewFileModePolicy`.
   *
   * 日本語
   * テキスト書き込みで新規作成するファイルのモード方針。既定は `'owner'`（`0o600`、umask 非依存）。
   * `'system'` はデーモンプロセスの umask（`0o666 & ~umask`）に従う。本番の配線では
   * `QWEN_SERVE_NEW_FILE_MODE` から導出する。`NewFileModePolicy` を参照。
   */
  newFileMode?: NewFileModePolicy;
}

/**
 * Build a `WorkspaceFileSystemFactory`. The factory itself is
 * stateless across requests; per-request state (the audit context)
 * lives on the bound `WorkspaceFileSystem` returned from `forRequest`.
 *
 * 日本語
 * `WorkspaceFileSystemFactory` を構築する。ファクトリ自体はリクエスト間で状態を持たず、
 * リクエスト単位の状態（監査コンテキスト）は `forRequest` が返す束縛済みの
 * `WorkspaceFileSystem` 側に置かれる。
 * 【補足】処理の流れ:
 *   1. ワークスペースルートを正規化し、空・入れ子を拒否する
 *   2. ルートごとに ignore ルール（.gitignore / .qwenignore）を読み込み freeze する
 *   3. 監査パブリッシャー・低レベル FS サービス・パスロックを 1 つずつ作り、全リクエストで共有する
 *   4. forRequest() はリクエストごとに WorkspaceFileSystemImpl を新規生成して返す
 * 呼び出し元: packages/cli/src/serve/server/fs-factory.ts。
 */
export function createWorkspaceFileSystemFactory(
  deps: CreateWorkspaceFileSystemFactoryDeps,
): WorkspaceFileSystemFactory {
  const boundWorkspaces = canonicalizeWorkspaces(deps.boundWorkspaces);
  if (boundWorkspaces.length === 0) {
    throw new Error('WorkspaceFileSystem requires at least one workspace root');
  }
  assertNoNestedWorkspaces(boundWorkspaces);
  const primaryWorkspace = boundWorkspaces[0]!;
  const workspaces = boundWorkspaces.map((workspace) => {
    const ignore =
      deps.ignore ??
      loadIgnoreRules({
        projectRoot: workspace,
        useGitignore: true,
        useQwenignore: true,
        ...(deps.customIgnoreFiles !== undefined
          ? { customIgnoreFiles: deps.customIgnoreFiles }
          : {}),
        ignoreDirs: [],
      });
    // Freeze each per-root `Ignore` instance so it cannot be mutated
    // after the factory builds it. The `Ignore` class exposes a public
    // `add(patterns): this` method that mutates state in-place; every
    // `forRequest()` returns a `WorkspaceFileSystemImpl` sharing these
    // same instances, so a future "ignore this pattern for this
    // session" feature calling `.add()` would silently corrupt
    // concurrent requests for that root.
    //
    // 日本語
    // ルートごとの `Ignore` インスタンスを freeze し、ファクトリ構築後に変更できないようにする。
    // `Ignore` クラスは状態をその場で変更する公開メソッド `add(patterns): this` を持つ。
    // `forRequest()` が返す `WorkspaceFileSystemImpl` はすべて同じインスタンスを共有するため、
    // 将来「このセッションだけこのパターンを無視する」ような機能が `.add()` を呼ぶと、
    // そのルートへの並行リクエストを黙って壊してしまう。
    Object.freeze(ignore);
    return { path: workspace, ignore };
  });
  const audit: AuditPublisher = createAuditPublisher({
    emit: deps.emit,
    boundWorkspace: primaryWorkspace,
    includeRawPaths: deps.includeRawPaths,
  });
  const lowFs = new StandardFileSystemService();
  const pathLocks = deps.pathLocks ?? new PathMutexRegistry();
  const newFileMode: NewFileModePolicy = deps.newFileMode ?? 'owner';

  const forRequest = (ctx: RequestContext): WorkspaceFileSystem =>
    new WorkspaceFileSystemImpl({
      primaryWorkspace,
      workspaces,
      trusted: deps.trusted,
      audit,
      ctx,
      lowFs,
      pathLocks,
      generationGuard: deps.generationGuard,
      newFileMode,
    });

  return {
    assertCanWrite() {
      deps.generationGuard?.assertOpen();
      assertTrustedForIntent(deps.trusted, 'write');
    },
    forRequest,
    // 【補足】同一ホストのツール書き込み。手順:
    //   1. ジェネレーションが開いているか確認（閉じていれば denied を監査して投げる）
    //   2. まずワークスペース内として解決を試みる
    //   3. 失敗理由が「ワークスペース外（path_outside_workspace）」のときだけ、
    //      ワークスペース外への書き込み経路（writeSameHostToolTextOutsideWorkspace）に切り替える。
    //      それ以外の失敗（シンボリックリンク脱出など）はそのまま拒否する
    //   4. ワークスペース内なら通常の writeTextOverwrite() で書き込む
    async writeSameHostToolText(ctx, request) {
      try {
        deps.generationGuard?.assertOpen();
      } catch (err) {
        throw recordSameHostToolWriteDenied(audit, ctx, request.path, err);
      }

      let resolved: ResolvedPath;
      try {
        resolved = await resolveWithinWorkspace(
          request.path,
          workspaces.map((workspace) => workspace.path),
          'write',
        );
        deps.generationGuard?.assertOpen();
      } catch (err) {
        if (
          !(err instanceof FsError && err.kind === 'path_outside_workspace')
        ) {
          throw recordSameHostToolWriteDenied(audit, ctx, request.path, err);
        }
        try {
          await writeSameHostToolTextOutsideWorkspace({
            request,
            trusted: deps.trusted,
            audit,
            ctx,
            pathLocks,
            generationGuard: deps.generationGuard,
            newFileMode,
          });
          return;
        } catch (outsideErr) {
          throw recordSameHostToolWriteDenied(
            audit,
            ctx,
            request.path,
            outsideErr,
          );
        }
      }

      try {
        await forRequest(ctx).writeTextOverwrite(resolved, request.content);
      } catch (err) {
        // 【補足】writeTextOverwrite 内部の失敗は内部で既に監査済み。ただしジェネレーション
        // 終了エラーはツール書き込みの拒否として明示的に記録しておく。
        if (isWorkspaceGenerationClosedError(err)) {
          recordSameHostToolWriteDenied(audit, ctx, request.path, err);
        }
        throw err;
      }
    },
  };
}

interface SameHostToolTextWriteDeps {
  request: SameHostToolTextWriteRequest;
  trusted: boolean;
  audit: AuditPublisher;
  ctx: RequestContext;
  pathLocks: PathMutexRegistry;
  generationGuard?: Pick<WorkspaceGenerationGuard, 'assertOpen'>;
  /** New-file mode policy for the external host-writer route. （ワークスペース外ホスト書き込み経路での新規ファイルのモード方針） */
  newFileMode: NewFileModePolicy;
}

// 【補足】ワークスペース外の絶対パスへの、組み込みツールによる上書き書き込み。
// 信頼チェック・サイズ上限・パスロック・アトミック書き込み・監査は通常経路と同じだが、
// ワークスペース境界チェックの代わりに resolveSameHostToolWriteTarget の検査を使う。
// ignore ルールやワークスペースの正規化は適用されない。
async function writeSameHostToolTextOutsideWorkspace(
  deps: SameHostToolTextWriteDeps,
): Promise<void> {
  const start = performance.now();
  deps.generationGuard?.assertOpen();
  assertTrustedForIntent(deps.trusted, 'write');
  enforceWriteSize(Buffer.byteLength(deps.request.content, 'utf-8'));
  const target = await resolveSameHostToolWriteTarget(deps.request.path);
  await deps.pathLocks.runExclusive(target, async () => {
    deps.generationGuard?.assertOpen();
    const meta = mergeWriteMeta(undefined, deps.request.meta ?? {});
    // 【補足】BOM 付きで書く指定なのに内容の先頭が既に U+FEFF なら、二重 BOM にならないよう取り除く。
    const content =
      meta.bom && deps.request.content.charCodeAt(0) === 0xfeff
        ? deps.request.content.slice(1)
        : deps.request.content;
    const result = await atomicWriteTextResolvedFile({
      target,
      content,
      mode: 'overwrite',
      meta,
      newFileModeBits: resolveNewFileModeBits(deps.newFileMode),
      assertGenerationOpen: () => deps.generationGuard?.assertOpen(),
    });
    deps.audit.recordAccess(deps.ctx, {
      intent: 'write',
      absolute: target,
      durationMs: performance.now() - start,
      sizeBytes: result.sizeBytes,
    });
  });
}

// 【補足】ワークスペース外書き込みの対象パスを検証・正規化する。
//   - 絶対パスで、怪しいパターン（paths.ts の hasSuspiciousPathPattern）を含まないこと
//   - 対象が存在しない（ENOENT）なら、親を realpath で正規化し、親がディレクトリであることを確認
//   - 存在するなら、シンボリックリンクでなく通常ファイルであり、realpath 後も同一ファイル
//     （dev/ino 一致）であることを確認して正規パスを返す
async function resolveSameHostToolWriteTarget(input: string): Promise<string> {
  if (!path.isAbsolute(input)) {
    throw new FsError(
      'path_outside_workspace',
      `same-host external tool write requires an absolute path: ${input}`,
    );
  }
  if (hasSuspiciousPathPattern(input)) {
    throw new FsError(
      'path_outside_workspace',
      `path contains suspicious pattern: ${input}`,
    );
  }

  let leaf: Awaited<ReturnType<typeof fsp.lstat>>;
  try {
    leaf = await fsp.lstat(input, { bigint: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw err;
    }
    const parent = await fsp.realpath(path.dirname(input));
    const parentStat = await fsp.lstat(parent, { bigint: true });
    if (!parentStat.isDirectory()) {
      throw new FsError(
        'parse_error',
        `parent path is not a directory: ${parent}`,
      );
    }
    return path.join(parent, path.basename(input));
  }

  if (leaf.isSymbolicLink()) {
    throw new FsError(
      'symlink_escape',
      `path is a symlink and cannot be overwritten: ${input}`,
      { hint: 'resolve the target explicitly before writing' },
    );
  }
  if (!leaf.isFile()) {
    throw new FsError('parse_error', `path is not a regular file: ${input}`);
  }
  const canonical = await fsp.realpath(input);
  const canonicalStat = await fsp.lstat(canonical, { bigint: true });
  if (!canonicalStat.isFile()) {
    throw new FsError(
      'parse_error',
      `canonical path is not a regular file: ${canonical}`,
    );
  }
  assertSameFile(leaf, canonicalStat, input, 'write');
  return canonical;
}

// 【補足】generationGuard.assertOpen() が投げる「ワークスペースのジェネレーションが閉じた」エラーの判定。
// このエラーは FsError に包まず、元の型のまま呼び出し元に伝える必要がある。
function isWorkspaceGenerationClosedError(error: unknown): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    error.code === 'workspace_generation_closed'
  );
}

// 【補足】ツール書き込みの拒否を fs.denied として監査し、投げるべきエラーを返す
// （ジェネレーション終了エラーはそのまま、それ以外は FsError に変換したもの）。
function recordSameHostToolWriteDenied(
  audit: AuditPublisher,
  ctx: RequestContext,
  input: string,
  error: unknown,
): Error {
  const fsError = wrapAsFsError(error);
  audit.recordDenied(ctx, {
    intent: 'write',
    input,
    errorKind: fsError.kind,
    hint: fsError.hint,
    message: fsError.message,
  });
  return isWorkspaceGenerationClosedError(error) && error instanceof Error
    ? error
    : fsError;
}

// 【補足】ワークスペースルート 1 つ分（正規化済みパスと、そのルート用の ignore ルール）。
interface WorkspaceRoot {
  path: string;
  ignore: Ignore;
}

// 【補足】WorkspaceFileSystemImpl のコンストラクタ引数。ctx 以外はファクトリ内で全リクエスト共有。
interface ImplDeps {
  primaryWorkspace: string;
  workspaces: readonly WorkspaceRoot[];
  trusted: boolean;
  audit: AuditPublisher;
  ctx: RequestContext;
  lowFs: StandardFileSystemService;
  pathLocks: PathMutexRegistry;
  generationGuard?: Pick<WorkspaceGenerationGuard, 'assertOpen'>;
  /** Mode policy for NEW files created by text writes. （テキスト書き込みで新規作成するファイルのモード方針） */
  newFileMode: NewFileModePolicy;
}

// 【補足】ワークスペースルート同士が入れ子（片方がもう片方の配下）になっていないことを確認する。
// 入れ子なら起動時（ファクトリ構築時）に例外で拒否する。【推測】入れ子を許すと、どのルートの ignore ルールを
// 適用するかが曖昧になるため。
function assertNoNestedWorkspaces(workspaces: readonly string[]): void {
  for (let i = 0; i < workspaces.length; i++) {
    const a = workspaces[i];
    if (a === undefined) continue;
    for (let j = i + 1; j < workspaces.length; j++) {
      const b = workspaces[j];
      if (b === undefined) continue;
      if (isWithinRoot(a, b) || isWithinRoot(b, a)) {
        throw new Error(
          `Nested workspace roots are not supported: ${JSON.stringify(
            a,
          )} and ${JSON.stringify(b)}`,
        );
      }
    }
  }
}

// 【補足】WorkspaceFileSystem のローカル実装。forRequest() ごとに生成される軽量オブジェクト。
// 各公開メソッドは概ね次の共通パターンを持つ:
//   generationGuard.assertOpen() → assertTrustedForIntent()（信頼チェック）→ 実処理
//   → 再度 assertOpen() → audit.recordAccess()、失敗時は recordAndWrap() で denied を監査して FsError を投げる。
// 【補足】`constructor(private readonly deps: ImplDeps)` は TypeScript のパラメータプロパティ構文で、
// 引数宣言と同時に `this.deps` フィールドを定義・代入する（Java ならフィールド宣言＋代入に相当）。
class WorkspaceFileSystemImpl implements WorkspaceFileSystem {
  constructor(private readonly deps: ImplDeps) {}

  // 【補足】パスを含むワークスペースルートを探す。入れ子は禁止されているが、念のため最長一致を採る。
  private workspaceForPath(p: string): WorkspaceRoot | undefined {
    let match: WorkspaceRoot | undefined;
    for (const workspace of this.deps.workspaces) {
      if (
        isWithinRoot(p, workspace.path) &&
        (match === undefined || workspace.path.length > match.path.length)
      ) {
        match = workspace;
      }
    }
    return match;
  }

  // 【補足】パスが ignore ルールに該当するかの判定。該当しても読み取り自体は拒否せず、
  // メタデータ（matchedIgnore）や一覧の ignored フラグとして呼び出し側に知らせるのに使う。
  private ignoreVerdict(
    p: ResolvedPath,
    kind: 'file' | 'directory' = 'file',
  ): IgnoreVerdict {
    const workspace = this.workspaceForPath(p as string);
    if (!workspace) return { ignored: false };
    return shouldIgnore(p, workspace.path, workspace.ignore, kind);
  }

  // 【補足】生の入力パスを、ワークスペース内に収まる正規化済み ResolvedPath に変換する。
  // intent（read/write/stat など）によって、存在しないパスを許すかなどの検査が変わる（paths.ts）。
  async resolve(input: string, intent: Intent): Promise<ResolvedPath> {
    try {
      this.deps.generationGuard?.assertOpen();
      const resolved = await resolveWithinWorkspace(
        input,
        this.deps.workspaces.map((workspace) => workspace.path),
        intent,
      );
      this.deps.generationGuard?.assertOpen();
      return resolved;
    } catch (err) {
      throw this.recordAndWrap(err, intent, input);
    }
  }

  async stat(p: ResolvedPath): Promise<FsStat> {
    const start = performance.now();
    try {
      this.deps.generationGuard?.assertOpen();
      assertTrustedForIntent(this.deps.trusted, 'stat');
      // 【補足】stat ではなく lstat を使い、シンボリックリンク自体の情報を返す（リンク先を辿らない）。
      const st = await fsp.lstat(p as string);
      this.deps.generationGuard?.assertOpen();
      const out: FsStat = {
        kind: kindFromStatLike(st),
        sizeBytes: st.size,
        modifiedMs: st.mtimeMs,
      };
      this.deps.audit.recordAccess(this.deps.ctx, {
        intent: 'stat',
        absolute: p,
        durationMs: performance.now() - start,
        sizeBytes: st.size,
      });
      return out;
    } catch (err) {
      throw this.recordAndWrap(err, 'stat', p as string);
    }
  }

  // 【補足】テキスト読み取り。手順: 引数検証 → readTextFromResolvedFile（エンコーディング判定・
  // 行/カーソル/バイト上限での部分読み取り）→ ignore 判定をメタに付与 → 監査。
  // HTTP の GET /file 系や ACP の readTextFile から使われる。
  async readText(
    p: ResolvedPath,
    opts: ReadTextOptions = {},
  ): Promise<{ content: string; meta: ReadMeta }> {
    const start = performance.now();
    try {
      this.deps.generationGuard?.assertOpen();
      assertTrustedForIntent(this.deps.trusted, 'read');
      // Reject `opts.line` values that the docstring forbids
      // (positive integer required). Without this guard `Infinity`
      // (`Infinity > 1` is true; `Infinity - 1` is still
      // `Infinity`) and floats (`2.5 - 1 = 1.5`) flow through to
      // `readFileWithLineAndLimit` and degrade silently to weird
      // truncation behavior. `NaN` and `0` happen to work via the
      // falsy fallback but that's accidental — prefer an explicit
      // error.
      //
      // 日本語
      // docstring が禁じている `opts.line` の値（正の整数が必須）を拒否する。このガードがないと
      // `Infinity`（`Infinity > 1` は true、`Infinity - 1` も `Infinity`）や小数（`2.5 - 1 = 1.5`）が
      // `readFileWithLineAndLimit` まで流れ、奇妙な切り詰め動作へ黙って劣化する。`NaN` と `0` は
      // falsy のフォールバックでたまたま動くが偶然にすぎない — 明示的なエラーの方が望ましい。
      if (
        opts.line !== undefined &&
        (!Number.isSafeInteger(opts.line) || opts.line < 1)
      ) {
        throw new FsError(
          'parse_error',
          `line must be a positive integer, got ${opts.line}`,
        );
      }
      if (
        opts.limit !== undefined &&
        (!Number.isSafeInteger(opts.limit) || opts.limit < 1)
      ) {
        throw new FsError(
          'parse_error',
          `limit must be a positive integer, got ${opts.limit}`,
        );
      }
      // Both name a starting point; honouring one and ignoring the other
      // would silently return the wrong window.
      // 日本語: どちらも開始位置を指定するので、片方を採用して他方を無視すると、誤った範囲を黙って返してしまう。
      if (opts.cursor !== undefined && opts.line !== undefined) {
        throw new FsError(
          'parse_error',
          'cursor and line are mutually exclusive; a cursor already encodes where to resume',
        );
      }
      if (
        opts.maxBytes !== undefined &&
        (!Number.isSafeInteger(opts.maxBytes) ||
          opts.maxBytes < 1 ||
          opts.maxBytes > MAX_READ_BYTES)
      ) {
        throw new FsError(
          'parse_error',
          `maxBytes must be a positive integer in [1, ${MAX_READ_BYTES}], got ${opts.maxBytes}`,
        );
      }
      const snapshot = await readTextFromResolvedFile(p, opts, this.deps.lowFs);
      this.deps.generationGuard?.assertOpen();
      const ignoreVerdict = this.ignoreVerdict(p, 'file');
      const meta = snapshot.meta;
      if (ignoreVerdict.ignored) meta.matchedIgnore = ignoreVerdict.category;
      this.deps.audit.recordAccess(this.deps.ctx, {
        intent: 'read',
        absolute: p,
        durationMs: performance.now() - start,
        sizeBytes: meta.sizeBytes,
        truncated: meta.truncated,
        matchedIgnore: meta.matchedIgnore,
      });
      return { content: snapshot.content, meta };
    } catch (err) {
      throw this.recordAndWrap(err, 'read', p as string);
    }
  }

  // 【補足】readBytesWindow() の簡易版。バッファだけを返す。
  async readBytes(
    p: ResolvedPath,
    opts: ReadBytesOptions = {},
  ): Promise<Buffer> {
    const out = await this.readBytesWindow(p, opts);
    return out.buffer;
  }

  // 【補足】バイナリの範囲読み取り。TOCTOU 対策として
  //   1. lstat（open 前）で通常ファイルか確認
  //   2. open した fd に対して fstat し、1 と同一ファイル（assertSameFile）か確認
  //   3. 読み取り後にもう一度 fstat し、内容が変わっていない（ino+size+mtime 一致）か確認
  // の 3 段階で検査する。範囲がファイル全体を覆うときだけ sha256 ハッシュを付ける。
  async readBytesWindow(
    p: ResolvedPath,
    opts: ReadBytesOptions = {},
  ): Promise<ReadBytesOutcome> {
    const start = performance.now();
    try {
      this.deps.generationGuard?.assertOpen();
      assertTrustedForIntent(this.deps.trusted, 'read');
      const offset = opts.offset ?? 0;
      const maxBytes = opts.maxBytes ?? MAX_READ_BYTES;
      if (!Number.isSafeInteger(offset) || offset < 0) {
        throw new FsError(
          'parse_error',
          `offset must be a non-negative integer, got ${offset}`,
        );
      }
      if (
        !Number.isSafeInteger(maxBytes) ||
        maxBytes < 1 ||
        maxBytes > MAX_READ_BYTES
      ) {
        throw new FsError(
          'parse_error',
          `maxBytes must be a positive integer in [1, ${MAX_READ_BYTES}], got ${maxBytes}`,
        );
      }
      const pre = await fsp.lstat(p as string);
      if (!pre.isFile()) {
        throw new FsError('parse_error', `path is not a regular file: ${p}`);
      }
      const fh = await fsp.open(p as string, 'r');
      let st: Awaited<ReturnType<typeof fh.stat>>;
      let buf: Buffer;
      try {
        st = await fh.stat();
        assertSameFile(pre, st, p as string, 'read');
        const available = Math.max(0, st.size - offset);
        const toRead = Math.min(maxBytes, available);
        buf = Buffer.allocUnsafe(toRead);
        if (toRead > 0) {
          const read = await fh.read(buf, 0, toRead, offset);
          buf =
            read.bytesRead === toRead ? buf : buf.subarray(0, read.bytesRead);
        }
        // Bind the returned bytes to a stable on-disk snapshot: an
        // in-place rewrite (size unchanged, content changed) or
        // append/truncate between the pre-stat and read would
        // otherwise leave us with a buffer that no longer matches
        // the file. Mirror `readStableRegularFileBuffer` and require
        // ino+size+mtime to be unchanged on the same fd before
        // emitting the response — clients use the full-window hash
        // as an optimistic-concurrency token, so a stale snapshot
        // must surface as a retryable `hash_mismatch`.
        //
        // 日本語
        // 返すバイト列を、ディスク上の安定したスナップショットに結び付ける。事前 stat と読み取りの
        // 間にその場での書き換え（サイズは同じで内容が変化）や追記/切り詰めがあると、ファイルと
        // 一致しないバッファを持つことになる。`readStableRegularFileBuffer` にならい、応答を返す前に
        // 同じ fd 上で ino+size+mtime が変わっていないことを要求する — クライアントは全範囲の
        // ハッシュを楽観的並行性制御のトークンとして使うので、古いスナップショットは再試行可能な
        // `hash_mismatch` として表面化させなければならない。
        const afterRead = await fh.stat();
        assertSameFile(st, afterRead, p as string, 'read');
        if (afterRead.size !== st.size || afterRead.mtimeMs !== st.mtimeMs) {
          throw new FsError('hash_mismatch', `file changed during read: ${p}`, {
            hint: 'retry after re-reading the latest file hash',
          });
        }
      } finally {
        await fh.close();
      }
      // 【補足】fd を閉じた後、パス名が今も同じ inode を指しているか（rename で差し替えられていないか）を確認する。
      await assertInodeStableAfterRead(p as string, st.ino);
      this.deps.generationGuard?.assertOpen();
      const fullWindow = offset === 0 && buf.length === st.size;
      const out: ReadBytesOutcome = {
        buffer: buf,
        sizeBytes: st.size,
        returnedBytes: buf.length,
        offset,
        truncated: !fullWindow,
        // 【補足】条件付きスプレッド。fullWindow のときだけ hash プロパティを追加する（undefined を入れないための書き方）。
        ...(fullWindow ? { hash: hashBuffer(buf) } : {}),
      };
      this.deps.audit.recordAccess(this.deps.ctx, {
        intent: 'read',
        absolute: p,
        durationMs: performance.now() - start,
        sizeBytes: buf.length,
        truncated: out.truncated,
      });
      return out;
    } catch (err) {
      throw this.recordAndWrap(err, 'read', p as string);
    }
  }

  // 【補足】ディレクトリ一覧。opendir で非同期イテレートし（`for await`）、各エントリに
  // ignore 判定を付ける。シンボリックリンクは辿らず kind: 'symlink' として返す。
  async list(p: ResolvedPath, opts: ListOptions = {}): Promise<FsEntry[]> {
    const start = performance.now();
    try {
      this.deps.generationGuard?.assertOpen();
      assertTrustedForIntent(this.deps.trusted, 'list');
      // Reject malformed caps the same way readText() guards `limit`/`line`:
      // an unvalidated Infinity/NaN/float/0/negative makes the
      // `entries.length >= opts.maxEntries` break check silently wrong.
      // 日本語: readText() が `limit`/`line` を守るのと同じ方法で不正な上限値を拒否する。
      // 検証しない Infinity/NaN/小数/0/負数は、`entries.length >= opts.maxEntries` による打ち切り判定を黙って狂わせる。
      if (
        opts.maxEntries !== undefined &&
        (!Number.isSafeInteger(opts.maxEntries) || opts.maxEntries < 1)
      ) {
        throw new FsError(
          'parse_error',
          `maxEntries must be a positive integer, got ${opts.maxEntries}`,
        );
      }
      const entries: FsEntry[] = [];
      const dir = await fsp.opendir(p as string);
      for await (const d of dir) {
        this.deps.generationGuard?.assertOpen();
        // `path.join(p, d.name)` is a shallow extension of an
        // already-canonical workspace path. Symlinked dirents are
        // tagged as `kind: 'symlink'` rather than auto-followed —
        // callers that want the target's containment can call
        // `resolve()` separately. Treating each child as
        // implicitly-resolved here would be a brand-cast bypass.
        //
        // 日本語
        // `path.join(p, d.name)` は既に正規化済みのワークスペースパスを 1 段延ばしただけのもの。
        // シンボリックリンクのエントリは自動で辿らず `kind: 'symlink'` として印を付ける —
        // リンク先がワークスペース内に収まるかを知りたい呼び出し側は別途 `resolve()` を呼べる。
        // ここで各子要素を暗黙に「解決済み」と扱うと、ブランド型キャストによる検査回避になってしまう。
        const childAbs = path.join(p as string, d.name);
        const kind = kindFromStatLike(d);
        const verdict = this.ignoreVerdict(
          childAbs as ResolvedPath,
          kind === 'directory' ? 'directory' : 'file',
        );
        if (verdict.ignored && !opts.includeIgnored) continue;
        entries.push({ name: d.name, kind, ignored: verdict.ignored });
        if (
          opts.maxEntries !== undefined &&
          entries.length >= opts.maxEntries
        ) {
          break;
        }
      }
      this.deps.generationGuard?.assertOpen();
      this.deps.audit.recordAccess(this.deps.ctx, {
        intent: 'list',
        absolute: p,
        durationMs: performance.now() - start,
        sizeBytes: entries.length,
        truncated:
          opts.maxEntries !== undefined && entries.length >= opts.maxEntries,
      });
      return entries;
    } catch (err) {
      throw this.recordAndWrap(err, 'list', p as string);
    }
  }

  // 【補足】ワークスペース相対の glob 検索。手順:
  //   1. パターンの事前検証（`..` や絶対パスを拒否）
  //   2. 検索ルートの決定（cwd 未指定なら全ワークスペース、指定時は realpath で境界確認）
  //   3. ルートごとに glob ライブラリで列挙（node_modules/.git は走査時に枝刈り）
  //   4. 各ヒットを realpath してワークスペース内か確認し、重複と ignore 対象を除外
  //   5. 除外件数を理由別（シンボリックリンク脱出・権限・一時的 I/O）に denied として監査
  async glob(pattern: string, opts: GlobOptions = {}): Promise<ResolvedPath[]> {
    const start = performance.now();
    try {
      this.deps.generationGuard?.assertOpen();
      assertTrustedForIntent(this.deps.trusted, 'glob');
      // Reject patterns up-front before delegating to `glob` — the
      // per-hit filter below catches escapes after the walk, but
      // letting a clearly out-of-workspace pattern reach `globAsync`
      // burns I/O *outside* the workspace before we drop the
      // results. Three rejection classes:
      //   1. `..` segments  — would let `cwd` be escaped lexically.
      //   2. POSIX absolute (`/etc/**`) — `glob` rooted outside cwd.
      //   3. Windows-style absolute / device prefixes (`C:\…`,
      //      `\\?\…`, `\\server\share`) — same hazard on the other
      //      platform. `path.isAbsolute` covers POSIX `/`; the
      //      drive-letter / UNC checks cover Win32 even when the
      //      daemon runs on POSIX (clients may send Win32 paths).
      //
      // 日本語
      // `glob` に委ねる前に、パターンを事前に拒否する — 下のヒットごとのフィルタは走査後に
      // 脱出を捕まえるが、明らかにワークスペース外のパターンを `globAsync` に到達させると、
      // 結果を捨てる前にワークスペース *外* で I/O を浪費してしまう。拒否するのは 3 種類:
      //   1. `..` セグメント — `cwd` から字句的に抜け出せてしまう。
      //   2. POSIX の絶対パス（`/etc/**`）— cwd の外を起点にした `glob` になる。
      //   3. Windows 形式の絶対パス / デバイス接頭辞（`C:\…`, `\\?\…`, `\\server\share`）—
      //      もう一方のプラットフォームでの同じ危険。`path.isAbsolute` は POSIX の `/` を
      //      カバーし、ドライブレター / UNC の検査は、デーモンが POSIX 上で動いていても
      //      Win32 をカバーする（クライアントが Win32 パスを送ってくる可能性があるため）。
      if (pattern.split(/[\\/]/).some((seg) => seg === '..')) {
        throw new FsError(
          'parse_error',
          `glob pattern may not contain '..' segments: ${pattern}`,
        );
      }
      if (
        path.isAbsolute(pattern) ||
        /^[A-Za-z]:[\\/]/.test(pattern) ||
        pattern.startsWith('\\\\') ||
        pattern.startsWith('//')
      ) {
        throw new FsError(
          'parse_error',
          `glob pattern must be workspace-relative: ${pattern}`,
          { hint: 'pass a relative pattern such as "src/**/*.ts"' },
        );
      }
      const searchRoots: Array<{ cwd: string; workspace: WorkspaceRoot }> = [];
      if (opts.cwd === undefined) {
        for (const workspace of this.deps.workspaces) {
          searchRoots.push({ cwd: workspace.path, workspace });
        }
      } else {
        const cwd = opts.cwd as string;
        let cwdReal: string;
        const directWorkspace = this.workspaceForPath(cwd);
        if (directWorkspace && cwd === directWorkspace.path) {
          cwdReal = cwd;
        } else {
          // `opts.cwd` is typed `ResolvedPath` but a brand cast in
          // calling code can produce a path that's never been verified.
          // Realpath before walking so `<ws>/link -> /etc` is rejected
          // before `globAsync` can enumerate outside the workspace.
          //
          // 日本語
          // `opts.cwd` の型は `ResolvedPath` だが、呼び出し側でのブランド型キャストにより、
          // 一度も検証されていないパスが来る可能性がある。走査前に realpath することで、
          // `<ws>/link -> /etc` のようなものを `globAsync` がワークスペース外を列挙する前に拒否する。
          try {
            cwdReal = await fsp.realpath(path.resolve(cwd));
          } catch (err) {
            const code = (err as NodeJS.ErrnoException)?.code;
            if (code === 'ENOENT') {
              throw new FsError(
                'path_not_found',
                `glob cwd does not exist: ${cwd}`,
                { cause: err },
              );
            }
            throw err;
          }
        }
        const workspace = this.workspaceForPath(cwdReal);
        if (!workspace) {
          throw new FsError(
            'path_outside_workspace',
            `glob cwd is outside workspace: ${cwd}`,
            { hint: 'opts.cwd must be a path obtained from fs.resolve()' },
          );
        }
        searchRoots.push({ cwd: cwdReal, workspace });
      }
      // Pass an `ignore` option so the glob library prunes
      // common-and-huge directories at traversal time. Without
      // this, `glob('**/*')` in a typical workspace walks every
      // file under `node_modules/` and `.git/` (often hundreds
      // of thousands of paths) before our per-hit `realpath` +
      // `lstat` filter drops them. The post-filter via
      // `shouldIgnore` is still authoritative — this is purely a
      // walk-time optimization that aligns with the
      // `loadIgnoreRules` defaults (which already include `.git`
      // as a default ignore dir).
      //
      // 日本語
      // glob ライブラリに `ignore` オプションを渡し、よくある巨大ディレクトリを走査時点で
      // 枝刈りさせる。これがないと、典型的なワークスペースでの `glob('**/*')` は
      // `node_modules/` や `.git/` 配下の全ファイル（しばしば数十万パス）を歩いた後で、
      // ヒットごとの `realpath` + `lstat` フィルタがそれらを捨てることになる。`shouldIgnore` による
      // 後段フィルタが依然として正式な判定であり、これは純粋に走査時の最適化 — `loadIgnoreRules` の
      // 既定値（既定の ignore ディレクトリとして `.git` を含む）とも整合している。
      // 【補足】下の各カウンタは、除外理由ごとの件数を最後にまとめて監査するためのもの。
      const out: ResolvedPath[] = [];
      const seenCanonicals = new Set<string>();
      const max = opts.maxResults ?? Number.POSITIVE_INFINITY;
      let escapedCount = 0;
      let permissionErrorCount = 0;
      let transientErrorCount = 0;
      const globErrors: unknown[] = [];
      let successfulGlobRoots = 0;
      for (const searchRoot of searchRoots) {
        this.deps.generationGuard?.assertOpen();
        if (out.length >= max) break;
        let matches: string[];
        try {
          await fsp.access(searchRoot.cwd, fsConstants.R_OK | fsConstants.X_OK);
          const rootStat = await fsp.stat(searchRoot.cwd);
          if (!rootStat.isDirectory()) {
            const err = new Error(
              `glob workspace root is not a directory: ${searchRoot.cwd}`,
            ) as NodeJS.ErrnoException;
            err.code = 'ENOTDIR';
            throw err;
          }
          matches = await globAsync(pattern, {
            cwd: searchRoot.cwd,
            nodir: false,
            absolute: true,
            dot: true,
            ignore: ['**/node_modules/**', '**/.git/**'],
          });
        } catch (err) {
          // 【補足】あるルートでの失敗は記録して次のルートへ進む。全ルートが失敗した場合だけ後で投げる。
          globErrors.push(err);
          this.deps.audit.recordDenied(this.deps.ctx, {
            intent: 'glob',
            input: pattern,
            errorKind: errorKindForRealpathFailure(err),
            hint: `glob failed for workspace root: ${errorCode(err) ?? 'unknown error'}`,
            pattern,
          });
          continue;
        }
        successfulGlobRoots += 1;
        for (const hit of matches) {
          this.deps.generationGuard?.assertOpen();
          if (out.length >= max) break;
          const absolute = path.resolve(hit);
          // Per-hit boundary check defends against a glob that
          // matches a symlink whose target escapes the workspace.
          // The literal path is in-workspace (the symlink itself
          // sits there), but the realpath isn't — so we resolve
          // each hit's symlink chain and compare the canonical to
          // the canonical workspace root.
          //
          // 日本語
          // ヒットごとの境界チェックは、リンク先がワークスペース外に抜けるシンボリックリンクに
          // glob が一致した場合への防御。字句上のパスはワークスペース内（リンク自体はそこにある）
          // だが realpath はそうではない — そこで各ヒットのリンクの連鎖を解決し、正規パスを
          // 正規化済みのワークスペースルートと比較する。
          let canonical: string;
          try {
            canonical = await fsp.realpath(absolute);
          } catch (err) {
            const code = errorCode(err);
            if (code === 'ENOENT' || code === 'ELOOP') {
              escapedCount += 1;
            } else if (code === 'EACCES' || code === 'EPERM') {
              permissionErrorCount += 1;
            } else {
              transientErrorCount += 1;
            }
            continue;
          }
          const inAnyWorkspace = this.deps.workspaces.some((workspace) =>
            isWithinRoot(canonical, workspace.path),
          );
          if (!inAnyWorkspace) {
            escapedCount += 1;
            continue;
          }
          if (seenCanonicals.has(canonical)) continue;
          // Check the dirent kind so directory ignore rules (`dist/`,
          // `.git/`, `node_modules/`) actually match — `shouldIgnore`
          // probes `<rel>/` for the directory filter, which the
          // underlying `ignore` library requires for trailing-slash
          // patterns. Probing every hit as a `file` (the prior
          // behavior) silently leaks ignored directories from
          // `glob('**/*')` even when `includeIgnored` is false. We
          // already realpath'd the hit, so an extra `lstat` here is
          // cheap; on `lstat` failure (raced unlink) we conservatively
          // treat the hit as a file so the file-pattern check still
          // runs.
          //
          // 日本語
          // エントリの種別を確認して、ディレクトリ用の ignore ルール（`dist/`, `.git/`,
          // `node_modules/`）が実際に一致するようにする — `shouldIgnore` はディレクトリ用
          // フィルタとして `<rel>/` を照会し、下層の `ignore` ライブラリは末尾スラッシュの
          // パターンにそれを必要とする。すべてのヒットを `file` として照会する（以前の挙動）と、
          // `includeIgnored` が false でも `glob('**/*')` から ignore 対象のディレクトリが黙って
          // 漏れる。ヒットは既に realpath 済みなので、ここでの追加の `lstat` は安価。`lstat` が
          // 失敗した場合（競合による unlink）は、ファイル用パターンの検査が走るよう保守的に
          // ファイルとして扱う。
          let dirent: { isDirectory(): boolean } | null = null;
          try {
            dirent = await fsp.lstat(canonical);
          } catch {
            dirent = null;
          }
          const kind = dirent?.isDirectory() ? 'directory' : 'file';
          const verdict = this.ignoreVerdict(canonical as ResolvedPath, kind);
          if (verdict.ignored && !opts.includeIgnored) continue;
          seenCanonicals.add(canonical);
          out.push(canonical as ResolvedPath);
        }
      }
      // 【補足】全ルートで glob が失敗した場合のみエラーにする（1 件ならそのまま、複数なら AggregateError）。
      if (globErrors.length > 0 && successfulGlobRoots === 0) {
        if (globErrors.length === 1) throw globErrors[0];
        throw new AggregateError(
          globErrors,
          'glob failed for all workspace roots',
        );
      }
      if (escapedCount > 0) {
        this.deps.audit.recordDenied(this.deps.ctx, {
          intent: 'glob',
          input: pattern,
          errorKind: 'symlink_escape',
          hint: `glob filtered ${escapedCount} hit(s) that resolved outside workspace`,
          pattern,
        });
      }
      if (permissionErrorCount > 0) {
        this.deps.audit.recordDenied(this.deps.ctx, {
          intent: 'glob',
          input: pattern,
          errorKind: 'permission_denied',
          hint: `glob skipped ${permissionErrorCount} hit(s) due to EACCES/EPERM`,
          pattern,
        });
      }
      if (transientErrorCount > 0) {
        this.deps.audit.recordDenied(this.deps.ctx, {
          intent: 'glob',
          input: pattern,
          errorKind: 'io_error',
          hint: `glob skipped ${transientErrorCount} hit(s) due to transient I/O errors`,
          pattern,
        });
      }
      this.deps.generationGuard?.assertOpen();
      // `absolute: primaryWorkspace` (rather than `cwd`) ties every
      // glob audit row's `pathHash` to the workspace itself.
      // The literal `pattern` field is the per-call signal;
      // `pathHash` is the workspace marker operators correlate
      // across audit rows.
      //
      // 日本語
      // （`cwd` ではなく）`absolute: primaryWorkspace` とすることで、glob のすべての監査行の
      // `pathHash` をワークスペース自体に結び付ける。呼び出しごとの信号は字句どおりの
      // `pattern` フィールドで、`pathHash` は運用者が監査行どうしを突き合わせるための
      // ワークスペースの目印になる。
      this.deps.audit.recordAccess(this.deps.ctx, {
        intent: 'glob',
        absolute: this.deps.primaryWorkspace,
        durationMs: performance.now() - start,
        sizeBytes: out.length,
        pattern,
      });
      return out;
    } catch (err) {
      throw this.recordAndWrap(err, 'glob', pattern);
    }
  }

  // 【補足】CAS（ハッシュ照合）付きのアトミックなテキスト書き込み。手順:
  //   1. 信頼チェック・オプション検証・サイズ上限
  //   2. パス単位の排他ロック（PathMutexRegistry.runExclusive）を取る
  //   3. replace なら既存ファイルのメタ（エンコーディング等）を読み expectedHash を照合、
  //      create なら対象が存在しないことを確認
  //   4. 既存メタと指定オプションを合成し、atomicWriteTextResolvedFile で tmp+rename 書き込み
  //   5. 結果のハッシュとメタを返し、監査する
  // HTTP の POST /file/write（routes/workspace-file-write.ts の writeTextAtomic 呼び出し）などから呼ばれる。
  async writeTextAtomic(
    p: ResolvedPath,
    content: string,
    opts: WriteTextAtomicOptions,
  ): Promise<WriteTextAtomicOutcome> {
    const start = performance.now();
    try {
      this.deps.generationGuard?.assertOpen();
      assertTrustedForIntent(this.deps.trusted, 'write');
      validateWriteTextAtomicOptions(opts);
      const decodedSizeBytes = Buffer.byteLength(content, 'utf-8');
      enforceWriteSize(decodedSizeBytes);
      const out = await this.deps.pathLocks.runExclusive(
        p as string,
        async () => {
          const existingMeta =
            opts.mode === 'replace'
              ? await readExistingTextMeta(p, opts.expectedHash)
              : undefined;
          if (opts.mode === 'create') {
            await assertCreateTargetAbsent(p as string);
          }
          this.deps.generationGuard?.assertOpen();
          const meta = mergeWriteMeta(existingMeta, opts);
          const result = await atomicWriteTextResolvedFile({
            target: p,
            content,
            mode: opts.mode,
            expectedHash: opts.expectedHash,
            meta,
            newFileModeBits: resolveNewFileModeBits(this.deps.newFileMode),
            assertGenerationOpen: () => this.deps.generationGuard?.assertOpen(),
          });
          const verdict = this.ignoreVerdict(p, 'file');
          if (verdict.ignored) meta.matchedIgnore = verdict.category;
          meta.sizeBytes = result.sizeBytes;
          meta.hash = result.hash;
          this.deps.audit.recordAccess(this.deps.ctx, {
            intent: 'write',
            absolute: p,
            durationMs: performance.now() - start,
            sizeBytes: result.sizeBytes,
            matchedIgnore: meta.matchedIgnore,
          });
          return {
            created: opts.mode === 'create',
            sizeBytes: result.sizeBytes,
            hash: result.hash,
            meta,
          };
        },
      );
      return out;
    } catch (err) {
      throw this.recordAndWrap(err, 'write', p as string);
    }
  }

  // 【補足】ハッシュ照合なしの上書き書き込み（ACP の writeTextFile や組み込みツール向け）。
  // 既存ファイルのメタ読み取りはベストエフォートで、失敗しても書き込みは止めない点が writeTextAtomic と異なる。
  async writeTextOverwrite(
    p: ResolvedPath,
    content: string,
    opts: WriteTextFileOptions = {},
  ): Promise<WriteTextAtomicOutcome> {
    const start = performance.now();
    try {
      this.deps.generationGuard?.assertOpen();
      assertTrustedForIntent(this.deps.trusted, 'write');
      const decodedSizeBytes = Buffer.byteLength(content, 'utf-8');
      enforceWriteSize(decodedSizeBytes);
      const out = await this.deps.pathLocks.runExclusive(
        p as string,
        async () => {
          // Determine `created` from a stat — NOT from whether the meta
          // read succeeded. The meta read is best-effort and can fail
          // on existing files (file_too_large, binary_file); those still
          // count as "the target existed", so `created: false`.
          // ENOENT here means "no entry at the target" → `created: true`.
          //
          // 日本語
          // `created` はメタの読み取りが成功したかどうかでは *なく*、stat から判定する。メタ読み取りは
          // ベストエフォートで、既存ファイルでも失敗し得る（file_too_large, binary_file）。それでも
          // 「対象は存在した」ので `created: false`。ここでの ENOENT は「対象にエントリがない」
          // → `created: true` を意味する。
          let targetExisted = false;
          try {
            await fsp.lstat(p as string);
            targetExisted = true;
          } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
              throw err;
            }
          }
          // Best-effort read of existing meta so we preserve detected
          // encoding / BOM / line-ending across overwrites — matches the
          // posture of `writeTextAtomic({mode:'replace'})` whose existing
          // meta is sourced the same way. ENOENT (new file) leaves
          // `existingMeta` undefined and `mergeWriteMeta` falls back to
          // its UTF-8 / no-BOM / lf defaults.
          //
          // 日本語
          // 既存ファイルのメタをベストエフォートで読み、上書きをまたいで検出済みのエンコーディング /
          // BOM / 改行コードを保持する — 既存メタを同じ方法で取得する
          // `writeTextAtomic({mode:'replace'})` と同じ姿勢。ENOENT（新規ファイル）なら
          // `existingMeta` は undefined のままで、`mergeWriteMeta` は UTF-8 / BOM なし / lf の既定値に
          // フォールバックする。
          let existingMeta: ReadMeta | undefined;
          try {
            existingMeta = await readExistingTextMeta(p);
          } catch (err) {
            // The meta read is best-effort — we only need it to preserve
            // encoding / BOM / line-ending hints across overwrites. The
            // overwrite itself never needs the existing content, so any
            // failure to read it must NOT block the write:
            //   - ENOENT          → new file, no meta to preserve (UTF-8/LF defaults)
            //   - EACCES / EPERM  → daemon can't read (e.g. 0o000 or
            //                       other-user-owned); the actual write
            //                       may still succeed if the parent dir
            //                       grants write. Bubbling here would
            //                       both regress pre-PR behavior AND let
            //                       agents probe file readability by
            //                       observing EACCES on overwrite.
            //   - file_too_large  → existing is >256 KiB; fall back to defaults
            //   - binary_file     → existing is binary; text meta is meaningless
            // Pre-PR, ACP `BridgeClient.writeTextFile` never read the
            // existing file at all, so a 1 MiB log, binary config, or
            // unreadable secret could always be overwritten by an agent
            // (subject only to the parent dir's write permission).
            // Bubbling any of these here would silently regress that.
            //
            // 日本語
            // メタ読み取りはベストエフォート — 必要なのは上書きをまたいでエンコーディング / BOM /
            // 改行コードのヒントを保つことだけ。上書き自体は既存内容を必要としないので、それが
            // 読めなくても書き込みを止めては *ならない*:
            //   - ENOENT          → 新規ファイル。保持すべきメタはない（UTF-8/LF の既定値）
            //   - EACCES / EPERM  → デーモンが読めない（例: 0o000 や他ユーザー所有）。親ディレクトリに
            //                       書き込み権限があれば実際の書き込みは成功し得る。ここでエラーを
            //                       伝播させると、PR 以前の挙動の退行になるうえ、上書き時の EACCES を
            //                       観察することでエージェントがファイルの読み取り可否を探れてしまう。
            //   - file_too_large  → 既存が 256 KiB 超。既定値にフォールバック
            //   - binary_file     → 既存がバイナリ。テキストのメタは無意味
            // PR 以前、ACP の `BridgeClient.writeTextFile` は既存ファイルを一切読まなかったので、
            // 1 MiB のログ、バイナリの設定ファイル、読めない秘密ファイルも常にエージェントが
            // 上書きできた（親ディレクトリの書き込み権限にのみ依存）。ここでこれらのいずれかを
            // 伝播させると、その挙動を黙って退行させてしまう。
            const code = (err as NodeJS.ErrnoException)?.code;
            const kind = (err as { kind?: string })?.kind;
            if (
              code !== 'ENOENT' &&
              code !== 'EACCES' &&
              code !== 'EPERM' &&
              kind !== 'file_too_large' &&
              kind !== 'binary_file'
            ) {
              throw err;
            }
          }
          this.deps.generationGuard?.assertOpen();
          const meta = mergeWriteMeta(existingMeta, opts);
          const result = await atomicWriteTextResolvedFile({
            target: p,
            content,
            mode: 'overwrite',
            meta,
            newFileModeBits: resolveNewFileModeBits(this.deps.newFileMode),
            assertGenerationOpen: () => this.deps.generationGuard?.assertOpen(),
          });
          const verdict = this.ignoreVerdict(p, 'file');
          if (verdict.ignored) meta.matchedIgnore = verdict.category;
          meta.sizeBytes = result.sizeBytes;
          meta.hash = result.hash;
          this.deps.audit.recordAccess(this.deps.ctx, {
            intent: 'write',
            absolute: p,
            durationMs: performance.now() - start,
            sizeBytes: result.sizeBytes,
            matchedIgnore: meta.matchedIgnore,
          });
          return {
            created: !targetExisted,
            sizeBytes: result.sizeBytes,
            hash: result.hash,
            meta,
          };
        },
      );
      return out;
    } catch (err) {
      throw this.recordAndWrap(err, 'write', p as string);
    }
  }

  // 【補足】ロックやハッシュ照合を伴わない単純なテキスト書き込み。core の
  // StandardFileSystemService.writeTextFile に委譲する（そちらが内部でアトミック書き込みを行う）。
  async writeText(
    p: ResolvedPath,
    content: string,
    opts?: WriteTextFileOptions,
  ): Promise<void> {
    const start = performance.now();
    try {
      this.deps.generationGuard?.assertOpen();
      assertTrustedForIntent(this.deps.trusted, 'write');
      // `Buffer.byteLength` returns the UTF-8 byte count without
      // allocating a Buffer. The earlier `Buffer.from(content,
      // 'utf-8')` materialized the entire payload (up to
      // `MAX_WRITE_BYTES = 5 MiB`) just to read its `.length`,
      // wasting heap on every write.
      //
      // 日本語
      // `Buffer.byteLength` は Buffer を確保せずに UTF-8 のバイト数を返す。以前の
      // `Buffer.from(content, 'utf-8')` は `.length` を読むためだけにペイロード全体
      // （最大 `MAX_WRITE_BYTES = 5 MiB`）を実体化しており、書き込みのたびにヒープを浪費していた。
      const sizeBytes = Buffer.byteLength(content, 'utf-8');
      enforceWriteSize(sizeBytes);
      // Pre-write TOCTOU guard — `atomicWriteFile`'s
      // `resolveSymlinkChain` follows symlinks at write time, so
      // a swap between the boundary's `resolve()` and this call
      // would land the write outside the workspace. ENOENT is
      // fine (ahead-of-create flow); an actual symlink is
      // rejected.
      //
      // 日本語
      // 書き込み前の TOCTOU ガード — `atomicWriteFile` の `resolveSymlinkChain` は書き込み時点で
      // シンボリックリンクを辿るので、境界の `resolve()` とこの呼び出しの間に差し替えがあると、
      // 書き込みがワークスペース外に着地してしまう。ENOENT は問題ない（作成前のフロー）が、
      // 実際のシンボリックリンクは拒否する。
      await assertNotSymlinkBeforeWrite(p as string);
      this.deps.generationGuard?.assertOpen();
      await this.deps.lowFs.writeTextFile({
        path: p as string,
        content,
        _meta: opts ? buildWriteMeta(opts) : undefined,
      });
      const verdict = this.ignoreVerdict(p, 'file');
      this.deps.audit.recordAccess(this.deps.ctx, {
        intent: 'write',
        absolute: p,
        durationMs: performance.now() - start,
        sizeBytes,
        matchedIgnore: verdict.ignored ? verdict.category : undefined,
      });
    } catch (err) {
      throw this.recordAndWrap(err, 'write', p as string);
    }
  }

  // 【補足】ハッシュ照合付きの文字列置換編集。手順:
  //   1. expectedHash の形式と oldText/newText を検証
  //   2. パスロック内でファイルのスナップショットを読み、ハッシュが一致するか確認（不一致は hash_mismatch）
  //   3. oldText がちょうど 1 回だけ現れることを確認（0 回 → text_not_found、複数 → ambiguous_text_match）
  //   4. 置換後の内容を replace モードでアトミック書き込み
  // エージェントの edit ツールと同じ「一意な文字列を置換する」意味論を、競合検出付きで提供する。
  async editAtomic(
    p: ResolvedPath,
    oldText: string,
    newText: string,
    opts: { expectedHash: ContentHash },
  ): Promise<WriteOutcome> {
    const start = performance.now();
    try {
      this.deps.generationGuard?.assertOpen();
      assertTrustedForIntent(this.deps.trusted, 'edit');
      if (!isContentHash(opts.expectedHash)) {
        throw new FsError(
          'parse_error',
          'expectedHash must match sha256:<64 lowercase hex chars>',
        );
      }
      if (typeof oldText !== 'string' || oldText.length === 0) {
        throw new FsError(
          'parse_error',
          `oldText must be a non-empty string for edit on ${p}`,
        );
      }
      if (typeof newText !== 'string') {
        throw new FsError('parse_error', 'newText must be a string');
      }
      const out = await this.deps.pathLocks.runExclusive(
        p as string,
        async () => {
          const snapshot = await readTextSnapshotFromResolvedFile(p);
          if (snapshot.meta.hash !== opts.expectedHash) {
            throw new FsError(
              'hash_mismatch',
              `expected ${opts.expectedHash}, found ${snapshot.meta.hash}`,
              { hint: 're-read the file and retry with the latest hash' },
            );
          }
          const current = snapshot.content;
          const occurrences = countOccurrences(current, oldText);
          if (occurrences === 0) {
            const snippet =
              oldText.length > 80 ? oldText.slice(0, 80) + '...' : oldText;
            throw new FsError('text_not_found', `oldText not found in ${p}`, {
              hint: `searched for: ${JSON.stringify(snippet)}`,
            });
          }
          if (occurrences > 1) {
            throw new FsError(
              'ambiguous_text_match',
              `oldText appears ${occurrences} times in ${p}`,
              {
                hint: 'pass a larger oldText span that occurs exactly once',
              },
            );
          }
          const idx = current.indexOf(oldText);
          // 【補足】String.replace ではなく slice で連結している。replace は newText 中の `$&` などを
          // 特殊パターンとして解釈してしまうため、文字どおりの置換にはこの方法が安全。
          const next =
            current.slice(0, idx) +
            newText +
            current.slice(idx + oldText.length);
          enforceWriteSize(Buffer.byteLength(next, 'utf-8'));
          this.deps.generationGuard?.assertOpen();
          const meta = mergeWriteMeta(snapshot.meta, {});
          const result = await atomicWriteTextResolvedFile({
            target: p,
            content: next,
            mode: 'replace',
            expectedHash: opts.expectedHash,
            meta,
            newFileModeBits: resolveNewFileModeBits(this.deps.newFileMode),
            assertGenerationOpen: () => this.deps.generationGuard?.assertOpen(),
          });
          const verdict = this.ignoreVerdict(p, 'file');
          if (verdict.ignored) meta.matchedIgnore = verdict.category;
          meta.sizeBytes = result.sizeBytes;
          meta.hash = result.hash;
          this.deps.audit.recordAccess(this.deps.ctx, {
            intent: 'edit',
            absolute: p,
            durationMs: performance.now() - start,
            sizeBytes: result.sizeBytes,
            matchedIgnore: meta.matchedIgnore,
          });
          return {
            writtenBytes: result.sizeBytes,
            hash: result.hash,
            meta,
          };
        },
      );
      return out;
    } catch (err) {
      throw this.recordAndWrap(err, 'edit', p as string);
    }
  }

  // 【補足】ハッシュ照合なしの編集。expectedHash があれば editAtomic に委譲する。
  // ない場合は最初の出現箇所を置換し（一意性は検査しない）、overwrite モードで書き込む。
  async edit(
    p: ResolvedPath,
    oldText: string,
    newText: string,
    opts?: { expectedHash?: ContentHash },
  ): Promise<WriteOutcome> {
    if (opts?.expectedHash !== undefined) {
      return this.editAtomic(p, oldText, newText, {
        expectedHash: opts.expectedHash,
      });
    }
    const start = performance.now();
    try {
      this.deps.generationGuard?.assertOpen();
      assertTrustedForIntent(this.deps.trusted, 'edit');
      if (oldText.length === 0) {
        throw new FsError(
          'parse_error',
          `oldText must be a non-empty string for edit on ${p}`,
          {
            hint: 'empty oldText would match at position 0 and silently prepend newText',
          },
        );
      }
      return await this.deps.pathLocks.runExclusive(p as string, async () => {
        const snapshot = await readTextSnapshotFromResolvedFile(p);
        const current = snapshot.content;
        const idx = current.indexOf(oldText);
        if (idx === -1) {
          const snippet =
            oldText.length > 80 ? oldText.slice(0, 80) + '…' : oldText;
          throw new FsError('parse_error', `oldText not found in ${p}`, {
            hint: `edit() expects oldText to appear verbatim; searched for: ${JSON.stringify(snippet)}`,
          });
        }
        const next =
          current.slice(0, idx) + newText + current.slice(idx + oldText.length);
        const writtenBytes = Buffer.byteLength(next, 'utf-8');
        enforceWriteSize(writtenBytes);
        this.deps.generationGuard?.assertOpen();
        const result = await atomicWriteTextResolvedFile({
          target: p,
          content: next,
          mode: 'overwrite',
          meta: mergeWriteMeta(snapshot.meta, {}),
          newFileModeBits: resolveNewFileModeBits(this.deps.newFileMode),
          assertGenerationOpen: () => this.deps.generationGuard?.assertOpen(),
        });
        const verdict = this.ignoreVerdict(p, 'file');
        this.deps.audit.recordAccess(this.deps.ctx, {
          intent: 'edit',
          absolute: p,
          durationMs: performance.now() - start,
          sizeBytes: result.sizeBytes,
          matchedIgnore: verdict.ignored ? verdict.category : undefined,
        });
        return { writtenBytes: result.sizeBytes };
      });
    } catch (err) {
      throw this.recordAndWrap(err, 'edit', p as string);
    }
  }

  // 【補足】バイナリアップロード用の no-clobber 作成。サイズ上限はテキスト用ではなく MAX_UPLOAD_BYTES。
  // 実際の書き込みは atomicPublishResolvedFile（tmp に書いてから link で公開）が行う。
  async writeBytesAtomic(
    p: ResolvedPath,
    data: Buffer,
  ): Promise<{ sizeBytes: number; hash: ContentHash }> {
    const start = performance.now();
    try {
      this.deps.generationGuard?.assertOpen();
      assertTrustedForIntent(this.deps.trusted, 'write');
      enforceWriteSize(data.length, MAX_UPLOAD_BYTES);
      const out = await this.deps.pathLocks.runExclusive(
        p as string,
        async () => {
          await assertCreateTargetAbsent(p as string);
          this.deps.generationGuard?.assertOpen();
          const result = await atomicPublishResolvedFile({
            target: p,
            buf: data,
            mode: 'create',
            assertGenerationOpen: () => this.deps.generationGuard?.assertOpen(),
          });
          const verdict = this.ignoreVerdict(p, 'file');
          this.deps.audit.recordAccess(this.deps.ctx, {
            intent: 'write',
            absolute: p,
            durationMs: performance.now() - start,
            sizeBytes: result.sizeBytes,
            matchedIgnore: verdict.ignored ? verdict.category : undefined,
          });
          return { sizeBytes: result.sizeBytes, hash: result.hash };
        },
      );
      return out;
    } catch (err) {
      // A no-clobber collision is the upload route's expected candidate-loop
      // outcome (it numbers on), not a boundary policy denial; auditing it
      // would emit one `fs.denied` per skipped occupied name.
      // 日本語: no-clobber の衝突はアップロードルートの候補ループで想定される結果（次の番号へ進む）であり、
      // 境界のポリシー拒否ではない。これを監査すると、使用済みでスキップした名前ごとに `fs.denied` が 1 件出てしまう。
      throw this.recordAndWrap(err, 'write', p as string, {
        audit: !(isFsError(err) && err.kind === 'file_already_exists'),
      });
    }
  }

  // 【補足】通常ファイルの削除。生の入力パスを受け取り、親ディレクトリだけをワークスペース内に解決する
  // （末尾要素まで解決するとシンボリックリンクを辿ってリンク先を消してしまうため）。
  // ロック内で「親の realpath が変わっていない」ことを unlink の前後で再確認し、
  // ワークスペースルート自体やシンボリックリンク・ディレクトリは削除を拒否する。
  async deleteFile(input: string): Promise<ResolvedPath> {
    const start = performance.now();
    try {
      this.deps.generationGuard?.assertOpen();
      assertTrustedForIntent(this.deps.trusted, 'delete');
      const basename = path.basename(input);
      if (
        !input ||
        input.includes('\0') ||
        hasSuspiciousPathPattern(input) ||
        input.endsWith('/') ||
        input.endsWith(path.sep) ||
        basename === '.' ||
        basename === '..'
      ) {
        throw new FsError(
          'parse_error',
          'Deletion requires a regular file path',
        );
      }
      // Resolve only the parent: resolving the leaf would follow symlinks.
      // 日本語: 親だけを解決する。末尾要素まで解決するとシンボリックリンクを辿ってしまう。
      const parent = await resolveWithinWorkspace(
        path.dirname(input),
        this.deps.workspaces.map((workspace) => workspace.path),
        'delete',
      );
      const target = path.join(parent, basename) as ResolvedPath;
      if (
        !this.workspaceForPath(target) ||
        this.deps.workspaces.some((workspace) => workspace.path === target)
      ) {
        throw new FsError(
          'path_outside_workspace',
          'Cannot delete a workspace root',
        );
      }
      return await this.deps.pathLocks.runExclusive(target, async () => {
        this.deps.generationGuard?.assertOpen();
        assertTrustedForIntent(this.deps.trusted, 'delete');
        if ((await fsp.realpath(parent)) !== parent) {
          throw new FsError('symlink_escape', 'Deletion parent changed');
        }
        const stat = await fsp.lstat(target);
        if (!stat.isFile()) {
          throw new FsError(
            stat.isSymbolicLink() ? 'symlink_escape' : 'parse_error',
            'Only regular files can be deleted',
          );
        }
        if ((await fsp.realpath(parent)) !== parent) {
          throw new FsError('symlink_escape', 'Deletion parent changed');
        }
        this.deps.generationGuard?.assertOpen();
        assertTrustedForIntent(this.deps.trusted, 'delete');
        const verdict = this.ignoreVerdict(target, 'file');
        await fsp.unlink(target);
        this.deps.audit.recordAccess(this.deps.ctx, {
          intent: 'delete',
          absolute: target,
          durationMs: performance.now() - start,
          sizeBytes: stat.size,
          matchedIgnore: verdict.ignored ? verdict.category : undefined,
        });
        return target;
      });
    } catch (err) {
      throw this.recordAndWrap(err, 'delete', input);
    }
  }

  // 【補足】ディレクトリとその中身の再帰削除。deleteFile と同様に親だけを解決し、ロック内で
  // 親と対象の realpath が変わっていないこと（シンボリックリンクへの差し替えがないこと）を確認してから
  // fs.rm(recursive) を実行する。削除中に中身が増えた場合（ENOTEMPTY）は再試行可能な io_error にする。
  async deleteDirectory(input: string): Promise<ResolvedPath> {
    const start = performance.now();
    try {
      this.deps.generationGuard?.assertOpen();
      assertTrustedForIntent(this.deps.trusted, 'delete');
      const basename = path.basename(input);
      if (
        !input ||
        input.includes('\0') ||
        input.endsWith('/') ||
        input.endsWith(path.sep) ||
        basename === '.' ||
        basename === '..'
      ) {
        throw new FsError('parse_error', 'Deletion requires a directory path');
      }
      if (hasSuspiciousPathPattern(input)) {
        throw new FsError(
          'path_outside_workspace',
          'path contains a suspicious pattern',
        );
      }
      const parent = await resolveWithinWorkspace(
        path.dirname(input),
        this.deps.workspaces.map((workspace) => workspace.path),
        'delete',
      );
      const target = path.join(parent, basename) as ResolvedPath;
      if (
        !this.workspaceForPath(target) ||
        this.deps.workspaces.some((workspace) => workspace.path === target)
      ) {
        throw new FsError(
          'path_outside_workspace',
          'Cannot delete a workspace root',
        );
      }
      return await this.deps.pathLocks.runExclusive(target, async () => {
        this.deps.generationGuard?.assertOpen();
        assertTrustedForIntent(this.deps.trusted, 'delete');
        if ((await fsp.realpath(parent)) !== parent) {
          throw new FsError('symlink_escape', 'Deletion parent changed');
        }
        const stat = await fsp.lstat(target);
        if (!stat.isDirectory()) {
          throw new FsError(
            stat.isSymbolicLink() ? 'symlink_escape' : 'parse_error',
            'Only directories can be deleted',
          );
        }
        if ((await fsp.realpath(target)) !== target) {
          throw new FsError('symlink_escape', 'Deletion directory changed');
        }
        this.deps.generationGuard?.assertOpen();
        assertTrustedForIntent(this.deps.trusted, 'delete');
        try {
          await fsp.rm(target, { recursive: true, force: false });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOTEMPTY') {
            throw new FsError(
              'io_error',
              'Directory contents changed during removal',
              {
                cause: error,
                hint: 'Retry deleting the directory.',
              },
            );
          }
          throw error;
        }
        const verdict = this.ignoreVerdict(target, 'directory');
        this.deps.audit.recordAccess(this.deps.ctx, {
          intent: 'delete',
          operation: 'rm',
          absolute: target,
          durationMs: performance.now() - start,
          matchedIgnore: verdict.ignored ? verdict.category : undefined,
        });
        return target;
      });
    } catch (error) {
      throw this.recordAndWrap(error, 'delete', input);
    }
  }

  // 【補足】既存の親の下にディレクトリを 1 つだけ新規作成する（再帰作成はしない）。
  // 対象が既に存在すれば file_already_exists、シンボリックリンクなら symlink_escape。
  async createDirectory(input: string): Promise<ResolvedPath> {
    const start = performance.now();
    try {
      this.deps.generationGuard?.assertOpen();
      assertTrustedForIntent(this.deps.trusted, 'write');
      const basename = path.basename(input);
      if (
        !input ||
        input.includes('\0') ||
        input.endsWith('/') ||
        input.endsWith(path.sep) ||
        basename === '.' ||
        basename === '..'
      ) {
        throw new FsError('parse_error', 'path must name a new directory');
      }
      if (hasSuspiciousPathPattern(input)) {
        throw new FsError(
          'path_outside_workspace',
          'path contains a suspicious pattern',
        );
      }
      const parent = await resolveWithinWorkspace(
        path.dirname(input),
        this.deps.workspaces.map((workspace) => workspace.path),
        'list',
      );
      const target = path.join(parent, basename) as ResolvedPath;
      return await this.deps.pathLocks.runExclusive(target, async () => {
        this.deps.generationGuard?.assertOpen();
        assertTrustedForIntent(this.deps.trusted, 'write');
        try {
          const existing = await fsp.lstat(target);
          if (existing.isSymbolicLink()) {
            throw new FsError('symlink_escape', 'directory path is a symlink');
          }
          throw new FsError('file_already_exists', 'path already exists');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        const parentStat = await fsp.lstat(parent);
        if (
          !parentStat.isDirectory() ||
          (await fsp.realpath(parent)) !== parent
        ) {
          throw new FsError('symlink_escape', 'directory parent changed');
        }
        this.deps.generationGuard?.assertOpen();
        try {
          await fsp.mkdir(target, { mode: 0o755 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
            throw new FsError('file_already_exists', 'path already exists');
          }
          throw error;
        }
        // 【補足】mkdir 直後に、作ったものが本当にディレクトリのままか（差し替えられていないか）を再確認する。
        if (!(await fsp.lstat(target)).isDirectory()) {
          throw new FsError('symlink_escape', 'created directory changed');
        }
        const verdict = this.ignoreVerdict(target, 'directory');
        this.deps.audit.recordAccess(this.deps.ctx, {
          intent: 'write',
          operation: 'mkdir',
          absolute: target,
          durationMs: performance.now() - start,
          sizeBytes: 0,
          matchedIgnore: verdict.ignored ? verdict.category : undefined,
        });
        return target;
      });
    } catch (error) {
      throw this.recordAndWrap(error, 'write', input);
    }
  }

  // 【補足】解決済みパスへのディレクトリ作成。実処理は ensureResolvedDirectory（シンボリックリンク検査付き）。
  async mkdir(p: ResolvedPath, opts?: { recursive?: boolean }): Promise<void> {
    const start = performance.now();
    try {
      this.deps.generationGuard?.assertOpen();
      assertTrustedForIntent(this.deps.trusted, 'write');
      const out = await this.deps.pathLocks.runExclusive(
        p as string,
        async () => {
          await ensureResolvedDirectory(p as string, {
            recursive: opts?.recursive ?? false,
            assertGenerationOpen: () => this.deps.generationGuard?.assertOpen(),
          });
          this.deps.generationGuard?.assertOpen();
          const verdict = this.ignoreVerdict(p, 'directory');
          this.deps.audit.recordAccess(this.deps.ctx, {
            intent: 'write',
            absolute: p,
            durationMs: performance.now() - start,
            sizeBytes: 0,
            operation: 'mkdir',
            matchedIgnore: verdict.ignored ? verdict.category : undefined,
          });
          return undefined;
        },
      );
      return out;
    } catch (err) {
      throw this.recordAndWrap(err, 'write', p as string);
    }
  }

  /**
   * Coerce an arbitrary thrown value into an `FsError`, emit the
   * matching `fs.denied` audit event, and return the typed error
   * for the caller to rethrow. Body methods invoke this in their
   * `catch` so:
   *   - raw fs errnos (`EACCES`, `ENOTDIR`, …) get categorized
   *     instead of escaping as opaque 5xx,
   *   - the audit log records every failure (the prior helper
   *     early-returned for non-`FsError`s and silently lost the
   *     event), and
   *   - routes can still rely on `instanceof FsError`
   *     for their `sendFsError` serializer.
   *
   * 日本語
   * 任意の throw された値を `FsError` に変換し、対応する `fs.denied` 監査イベントを発行して、
   * 呼び出し側が再 throw するための型付きエラーを返す。各メソッド本体は `catch` でこれを呼ぶので:
   *   - 生の fs の errno（`EACCES`, `ENOTDIR`, …）が分類され、不透明な 5xx として漏れない
   *   - 監査ログがすべての失敗を記録する（以前のヘルパーは `FsError` 以外で早期 return して
   *     イベントを黙って失っていた）
   *   - ルートは引き続き `sendFsError` シリアライザで `instanceof FsError` に頼れる
   * 【補足】例外: ジェネレーション終了エラーは変換も監査もせずそのまま返す。
   * `opts.audit === false` なら変換だけ行い監査しない（writeBytesAtomic の衝突時）。
   */
  private recordAndWrap(
    err: unknown,
    intent: Intent,
    input: string,
    opts?: { audit?: boolean },
  ): Error {
    if (
      err instanceof Error &&
      'code' in err &&
      err.code === 'workspace_generation_closed'
    ) {
      return err;
    }
    const fs = wrapAsFsError(err);
    if (opts?.audit === false) {
      return fs;
    }
    this.deps.audit.recordDenied(this.deps.ctx, {
      intent,
      input,
      errorKind: fs.kind,
      hint: fs.hint,
      // Quote the underlying OS / FsError message so audit
      // consumers debugging a production incident can see the
      // actual cause (errno text, byte counts, glob pattern,
      // etc.) rather than just `errorKind` + `hint`.
      // 日本語: 下層の OS / FsError のメッセージを引用し、本番障害を調査する監査ログ利用者が
      // `errorKind` + `hint` だけでなく実際の原因（errno の文言、バイト数、glob パターンなど）を見られるようにする。
      message: fs.message,
      // For glob denials (parse_error pattern rejection,
      // catastrophic walk failures) the input IS the pattern
      // already; surfacing it on the dedicated `pattern` field
      // keeps the schema parallel with successful `recordAccess`
      // glob rows so consumers can `data.pattern` without
      // branching on intent.
      // 日本語: glob の拒否（parse_error によるパターン拒否や、走査全体の失敗）では input が既にパターンそのもの。
      // それを専用の `pattern` フィールドにも出すことで、成功時の `recordAccess` の glob 行とスキーマが揃い、
      // 利用者は intent で分岐せずに `data.pattern` を読める。
      pattern: intent === 'glob' ? input : undefined,
    });
    return fs;
  }
}

const CONTENT_HASH_RE = /^sha256:[0-9a-f]{64}$/;

// 【補足】型ガード関数。戻り値型 `value is ContentHash` により、true を返した分岐では
// TypeScript が value を ContentHash 型として扱う（Java の instanceof による型の絞り込みに近い）。
export function isContentHash(value: unknown): value is ContentHash {
  return typeof value === 'string' && CONTENT_HASH_RE.test(value);
}

// 【補足】atomicWriteTextResolvedFile の入力。meta はエンコーディング・BOM・改行コードの指定で、
// content をこの形式にエンコードしてから書き込む。
interface AtomicWriteTextInput {
  target: string;
  content: string;
  mode: WriteMode;
  expectedHash?: ContentHash;
  meta: ReadMeta;
  /**
   * Mode bits for a NEW target (existing targets always preserve their
   * on-disk mode). Undefined falls back to the owner-only `0o600`
   * default; callers wired with a `NewFileModePolicy` pass
   * `resolveNewFileModeBits(policy)` here.
   *
   * 日本語
   * 新規作成する対象のモードビット（既存の対象は常にディスク上のモードを保持する）。
   * undefined なら所有者のみの `0o600` 既定値にフォールバックする。`NewFileModePolicy` を
   * 受け取っている呼び出し側は、ここに `resolveNewFileModeBits(policy)` を渡す。
   */
  newFileModeBits?: number;
  assertGenerationOpen?: () => void;
}

interface AtomicWriteTextOutcome {
  sizeBytes: number;
  hash: ContentHash;
  stat: Awaited<ReturnType<typeof fsp.lstat>>;
}

function validateWriteTextAtomicOptions(opts: WriteTextAtomicOptions): void {
  // `'overwrite'` is intentionally rejected here even though the
  // `WriteMode` union admits it. The `'overwrite'` variant skips the
  // expectedHash CAS gate AND requires the caller to handle existing
  // text-meta detection (encoding/BOM/line-ending preservation) and
  // the `created` outcome flag — none of which `writeTextAtomic`'s
  // existing branches do. Direct callers of `writeTextAtomic({mode:
  // 'overwrite'})` would silently lose CRLF on Windows files and
  // report `created: false` for new files. The dedicated
  // `writeTextOverwrite()` method handles those correctly and is the
  // only supported entry point for unconditional-overwrite semantics.
  //
  // 日本語
  // `WriteMode` のユニオンは `'overwrite'` を含むが、ここでは意図的に拒否する。`'overwrite'` は
  // expectedHash による CAS ゲートを飛ばすうえ、既存テキストのメタ検出（エンコーディング/BOM/
  // 改行コードの保持）と `created` 結果フラグの扱いを呼び出し側に要求するが、`writeTextAtomic` の
  // 既存の分岐はそのどれも行わない。`writeTextAtomic({mode: 'overwrite'})` を直接呼ぶと、
  // Windows のファイルの CRLF が黙って失われ、新規ファイルでも `created: false` と報告される。
  // 専用の `writeTextOverwrite()` メソッドはそれらを正しく扱い、無条件上書きの意味論に対する
  // 唯一のサポートされた入口となっている。
  if (opts.mode !== 'create' && opts.mode !== 'replace') {
    throw new FsError(
      'parse_error',
      'mode must be either "create" or "replace" (use writeTextOverwrite() for unconditional overwrites)',
    );
  }
  if (opts.expectedHash !== undefined && !isContentHash(opts.expectedHash)) {
    throw new FsError(
      'parse_error',
      'expectedHash must match sha256:<64 lowercase hex chars>',
    );
  }
  if (opts.mode === 'replace' && opts.expectedHash === undefined) {
    throw new FsError(
      'parse_error',
      'expectedHash is required when mode is "replace"',
    );
  }
  if (
    opts.lineEnding !== undefined &&
    opts.lineEnding !== 'lf' &&
    opts.lineEnding !== 'crlf'
  ) {
    throw new FsError('parse_error', 'lineEnding must be "lf" or "crlf"');
  }
}

// 【補足】`ReadMeta & { sizeBytes: number }` は交差型（intersection type）で、
// ReadMeta のうち sizeBytes を必須にした型を表す。TextSnapshot はさらに hash も必須（ファイル全体を読んだ場合）。
interface TextReadOutcome {
  content: string;
  meta: ReadMeta & { sizeBytes: number };
}

interface TextSnapshot extends TextReadOutcome {
  meta: ReadMeta & { hash: ContentHash; sizeBytes: number };
}

// 【補足】テキスト読み取りの振り分け。
//   - cursor 指定あり → readTextCursorWindowFromResolvedFile（バイトオフセットから O(1) で再開）
//   - MAX_READ_BYTES 超かつ窓指定（line/limit/maxBytes）あり → readLargeTextWindowFromResolvedFile（ストリーム読み取り）
//   - それ以外 → readTextSnapshotFromResolvedFile（全体を読み込んでデコード。上限超過なら file_too_large）
async function readTextFromResolvedFile(
  p: ResolvedPath,
  opts: ReadTextOptions,
  lowFs: StandardFileSystemService,
): Promise<TextReadOutcome> {
  const pre = await fsp.lstat(p as string);
  if (pre.isSymbolicLink()) {
    throw new FsError('symlink_escape', `path is a symlink: ${p}`, {
      hint: 're-resolve the target file instead of reading through a link',
    });
  }
  if (!pre.isFile()) {
    throw new FsError('parse_error', `path is not a regular file: ${p}`);
  }

  // Any explicit window argument is the caller stating it accepts partial
  // content, which is what the large-file path returns. Gating on `limit`
  // alone got this backwards in both directions: `{ line: 900_000_000,
  // limit: 20 }` was admitted despite costing a full scan, while
  // `{ maxBytes: 4096 }` — satisfiable from the first 4 KiB — was refused.
  // Cost is bounded by MAX_TEXT_SCAN_BYTES, not by which knob was set.
  //
  // A read with no window argument at all still fails: an agent that
  // believes it holds the whole file may write it back truncated. The
  // omitted `hash` blocks that for `editText`/`writeTextAtomic`, but
  // `writeTextOverwrite` takes no hash, so `truncated: true` is the only
  // signal on that path — refusing the unbounded read keeps the caller
  // from ever being in that position by accident.
  // Cursor reads branch before the size check, not by widening `wantsWindow`.
  // Adding `cursor` there would fix only large files: a cursor read of a file
  // *under* MAX_READ_BYTES would still land on the snapshot path, which knows
  // only `line`/`limit` and would silently ignore the cursor and return from
  // line 0 — a wrong answer, worse than the refusal the large case would give.
  //
  // 日本語
  // 明示的な窓（window）引数はどれも、呼び出し側が部分的な内容を受け入れるという意思表示であり、
  // 大きなファイルの経路が返すのはまさにそれ。`limit` だけでゲートしていたのは両方向に誤っていた:
  // `{ line: 900_000_000, limit: 20 }` は全体走査のコストがかかるのに許可され、
  // `{ maxBytes: 4096 }` — 先頭 4 KiB で満たせる — は拒否されていた。コストを抑えるのは
  // MAX_TEXT_SCAN_BYTES であり、どのつまみが設定されたかではない。
  //
  // 窓引数がまったくない読み取りは引き続き失敗させる: ファイル全体を持っていると思い込んだ
  // エージェントは、切り詰められた内容を書き戻すかもしれない。`editText`/`writeTextAtomic` では
  // `hash` が省略されていることがそれを阻むが、`writeTextOverwrite` はハッシュを取らないので
  // その経路では `truncated: true` が唯一の信号になる — 上限なしの読み取りを拒否することで、
  // 呼び出し側がうっかりその状況に陥ることを防ぐ。
  // カーソル読み取りは `wantsWindow` を広げるのではなく、サイズ検査の前で分岐する。
  // そこに `cursor` を加えても直るのは大きなファイルだけ: MAX_READ_BYTES *未満* のファイルの
  // カーソル読み取りはスナップショット経路に落ち、その経路は `line`/`limit` しか知らないので
  // カーソルを黙って無視して 0 行目から返す — 大きいファイルの場合の拒否よりも悪い、誤った答えになる。
  if (opts.cursor !== undefined) {
    return readTextCursorWindowFromResolvedFile(p, pre, opts, lowFs);
  }

  const wantsWindow =
    opts.limit !== undefined ||
    opts.maxBytes !== undefined ||
    opts.line !== undefined;
  if (pre.size > MAX_READ_BYTES && wantsWindow) {
    return readLargeTextWindowFromResolvedFile(p, pre, opts, lowFs);
  }
  return readTextSnapshotFromResolvedFile(p, opts, pre);
}

// 【補足】ファイル全体を読み込んでデコードし、行・バイト数で切り出すスナップショット読み取り。
// ハッシュはファイル全体の生バイトから計算するので、edit/editAtomic の CAS 照合にも使われる。
// 手順: lstat 検査 → サイズ上限 → 安定読み取り（readStableRegularFileBuffer）→ バイナリ判定
// → エンコーディング判定してデコード → 行範囲の切り出し → バイト上限での切り詰め → 次ページのカーソル生成。
// 【補足】`Awaited<ReturnType<typeof fsp.lstat>>` は「fsp.lstat の戻り値の Promise を解いた型」（= Stats）。
async function readTextSnapshotFromResolvedFile(
  p: ResolvedPath,
  opts: ReadTextOptions = {},
  knownPre?: Awaited<ReturnType<typeof fsp.lstat>>,
): Promise<TextSnapshot> {
  const pre = knownPre ?? (await fsp.lstat(p as string));
  if (pre.isSymbolicLink()) {
    throw new FsError('symlink_escape', `path is a symlink: ${p}`, {
      hint: 're-resolve the target file instead of reading through a link',
    });
  }
  if (!pre.isFile()) {
    throw new FsError('parse_error', `path is not a regular file: ${p}`);
  }
  // Hard size gate before reading the full raw snapshot. Files above
  // this cap need a finite text line limit or an explicit
  // `readBytesWindow()` byte window instead of a full decoded snapshot.
  // 日本語: 生のスナップショット全体を読む前の厳格なサイズゲート。この上限を超えるファイルは、
  // デコード済みの全体スナップショットではなく、有限の行数制限か `readBytesWindow()` による明示的なバイト窓が必要。
  if (pre.size > MAX_READ_BYTES) {
    throw new FsError(
      'file_too_large',
      `file of ${pre.size} bytes exceeds read cap of ${MAX_READ_BYTES} bytes`,
      {
        hint: 'use a finite line limit for large UTF-8 text, or readBytes for explicit byte-windowed access',
      },
    );
  }

  const raw = await readStableRegularFileBuffer(p as string, pre);
  if (looksBinary(raw)) {
    throw new FsError('binary_file', `binary file: ${p}`, {
      hint: 'use readBytes for binary content',
    });
  }

  const decoded = await decodeBufferWithEncodingInfoAsync(raw);
  const startLineIndex = opts.line !== undefined ? opts.line - 1 : 0;
  const sliced = sliceDecodedText(
    decoded.content,
    startLineIndex,
    opts.limit ?? Number.POSITIVE_INFINITY,
  );
  const maxOutputBytes = opts.maxBytes ?? MAX_READ_BYTES;
  const sizeOutcome = enforceReadSize(raw.length, maxOutputBytes);
  let content = sliced.content;
  let byteTruncated = false;
  const meta: TextSnapshot['meta'] = {
    encoding: decoded.encoding,
    bom: decoded.bom,
    // Detected across the whole decoded file, not the returned slice. A slice
    // holding one CRLF line arrives as text ending in '\r' with the '\n'
    // consumed as its terminator, so testing the slice reports 'lf' — and one
    // page of a cursor sequence would then disagree with the next about the
    // same file.
    // 日本語: 返す部分ではなく、デコード済みのファイル全体から判定する。CRLF の行を 1 行だけ含む部分は、
    // '\n' が行終端として消費され '\r' で終わるテキストとして届くため、部分で判定すると 'lf' と報告されてしまう —
    // するとカーソルによる連続読み取りのあるページと次のページで、同じファイルについて判定が食い違う。
    lineEnding: detectLineEnding(decoded.content),
    sizeBytes: raw.length,
    originalLineCount: sliced.originalLineCount,
    hash: hashBuffer(raw),
  };

  const output = Buffer.from(content, 'utf-8');
  if (output.length > maxOutputBytes) {
    content = safeUtf8Truncate(output, maxOutputBytes).toString('utf-8');
    meta.truncated = true;
    byteTruncated = true;
  }
  if (sizeOutcome.truncated) {
    meta.truncated = true;
  }

  if (
    opts.limit !== undefined &&
    Number.isFinite(opts.limit) &&
    sliced.originalLineCount > opts.limit + startLineIndex
  ) {
    meta.truncated = true;
  }

  // 【補足】末尾が改行で終わるファイルは split すると最後に空行が 1 つ増えるので、その分を差し引いて
  // 「実際にページングできる行数」とする。
  const pageableLineCount =
    sliced.originalLineCount - (decoded.content.endsWith('\n') ? 1 : 0);
  meta.hasMore = byteTruncated || sliced.endLine < pageableLineCount;
  // A byte offset into the file is only derivable when the decoded text and
  // the file agree byte-for-byte. For GBK, Shift_JIS, or UTF-16 the decoded
  // string is a UTF-8 re-encoding whose lengths are unrelated to the file's,
  // so a cursor built from it would point at the wrong byte. Such a read still
  // reports `hasMore` honestly — it has more to give, it just cannot be paged.
  // A byte-truncated slice ends mid-line, so there is no line start to resume
  // from; `hasMore` still says content remains. Every cursor this boundary
  // mints points at a line start, so a client following cursors never skips
  // the tail of a line it was only shown part of.
  //
  // 日本語
  // ファイル内のバイトオフセットが導出できるのは、デコード後のテキストとファイルがバイト単位で
  // 一致する場合だけ。GBK、Shift_JIS、UTF-16 では、デコード後の文字列は UTF-8 で再エンコードされた
  // ものでファイルとは長さが無関係なので、そこから作ったカーソルは誤ったバイトを指してしまう。
  // そのような読み取りでも `hasMore` は正直に報告する — 続きはあるが、ページングできないだけ。
  // バイト数で切り詰めた部分は行の途中で終わるので、再開すべき行頭が存在しない。`hasMore` は
  // それでも内容が残っていると伝える。この境界が発行するカーソルはすべて行頭を指すので、
  // カーソルを辿るクライアントが、一部しか見せられなかった行の残りを読み飛ばすことはない。
  const bomBytes = decoded.bom ? 3 : 0;
  const decodedBytesMatchSource =
    isUtf8CompatibleEncoding(decoded.encoding) &&
    Buffer.from(decoded.content, 'utf-8').equals(raw.subarray(bomBytes));
  if (meta.hasMore && !byteTruncated && decodedBytesMatchSource) {
    // `decodeBufferWithEncodingInfoAsync` strips the BOM, so decoded offsets
    // run short by its length. A BOM on a byte-compatible encoding is UTF-8,
    // whose marker is three bytes.
    // 日本語: `decodeBufferWithEncodingInfoAsync` は BOM を取り除くので、デコード後のオフセットは BOM の長さ分短くなる。
    // バイト互換なエンコーディングでの BOM は UTF-8 のものであり、その印は 3 バイト。
    const startByte = bomBytes + sliced.startByteOffset;
    const contentBytes = Buffer.byteLength(content, 'utf-8');
    // Whole lines consumed their terminator; a byte-truncated slice stopped
    // mid-line and resumes at exactly what was returned.
    // 日本語: 行全体を返した場合はその行終端も消費済み。バイト数で切り詰めた部分は行の途中で止まり、返した位置からちょうど再開する。
    // 【補足】ここに来るのは !byteTruncated の場合だけなので、+1 は返した最終行の '\n' 1 バイト分。
    const nextOffset = startByte + contentBytes + 1;
    if (nextOffset < raw.length) {
      meta.nextCursor = encodeTextCursor({
        off: nextOffset,
        size: raw.length,
        dev: String(pre.dev),
        ino: String(pre.ino),
      });
    }
  }

  return { content, meta };
}

/**
 * Stability check for a streamed *prefix* window.
 *
 * The full-snapshot path can demand byte-for-byte stability (`size` and
 * `mtimeMs` unchanged) because it returns the whole file: any change
 * invalidates the result. A line window does not return the whole file, so
 * demanding whole-file stability rejects reads whose returned bytes are
 * still perfectly valid — and the case it rejects is the one this feature
 * exists for. Appending to a log does not change lines 1-20, but under an
 * equality check every read of a live log is a coin flip.
 *
 * So the streamed path accepts growth, but rejects shrinkage and same-size
 * version changes. The latter preserves the stable-read protection against
 * in-place overwrites while still allowing append-only logs.
 *
 * The residual gap is a writer that changes existing bytes and grows past the
 * original size inside one read window while keeping the same inode. Metadata
 * cannot distinguish that from a pure append; hashing the prefix would make
 * every page O(n), defeating the cursor.
 *
 * 日本語
 * ストリームで読む *先頭部分* の窓に対する安定性チェック。
 *
 * 全体スナップショットの経路はファイル全体を返すので、バイト単位の安定性（`size` と `mtimeMs` が
 * 不変）を要求できる: どんな変化も結果を無効にする。行の窓はファイル全体を返さないので、
 * ファイル全体の安定性を要求すると、返したバイトが完全に有効なままの読み取りまで拒否してしまう —
 * しかも拒否されるのは、まさにこの機能が存在する理由となるケース。ログへの追記は 1〜20 行目を
 * 変えないが、等価チェックの下では稼働中のログの読み取りが毎回運任せになる。
 *
 * そこでストリーム経路は増加は受け入れ、縮小と同サイズでのバージョン変化は拒否する。後者により、
 * 追記専用のログを許しつつ、その場での上書きに対する安定読み取りの保護を維持する。
 *
 * 残るすき間は、同じ inode のまま、1 回の読み取り窓の間に既存バイトを書き換え、かつ元のサイズを
 * 超えて伸ばす書き手。メタデータでは純粋な追記と区別できず、先頭部分をハッシュすると毎ページが
 * O(n) になりカーソルの意味がなくなる。
 */
function assertStreamWindowStable(
  before: {
    size: number | bigint;
    mtimeMs: number | bigint;
    ctimeMs: number | bigint;
  },
  after: {
    size: number | bigint;
    mtimeMs: number | bigint;
    ctimeMs: number | bigint;
  },
  p: ResolvedPath,
  reason: string,
): void {
  const beforeSize = toBigInt(before.size);
  const afterSize = toBigInt(after.size);
  if (
    afterSize < beforeSize ||
    (afterSize === beforeSize &&
      (after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs))
  ) {
    throw new FsError('hash_mismatch', `${reason}: ${p}`, {
      hint: 'retry after re-reading the latest file',
    });
  }
}

/**
 * Byte-cursor page. Reaches any offset in O(1), so `MAX_TEXT_SCAN_BYTES` does
 * not apply here — that budget exists only because line offsets must be
 * resolved by scanning.
 *
 * The fd-bound TOCTOU discipline is lifted verbatim from
 * `readLargeTextWindowFromResolvedFile`. It is deliberately *not* copied from
 * `readBytesWindow`, which sits next door and looks like the closer model but
 * still demands `size`/`mtimeMs` equality after the read — the check `e784e6d`
 * relaxed precisely because it fails every page of an actively-written log.
 *
 * 日本語
 * バイトカーソルによるページ。任意のオフセットに O(1) で到達できるので、`MAX_TEXT_SCAN_BYTES` は
 * ここでは適用されない — その予算は、行オフセットを走査で求めなければならないから存在するだけ。
 *
 * fd に結び付けた TOCTOU 対策の規律は `readLargeTextWindowFromResolvedFile` からそのまま流用している。
 * すぐ隣にあってより近い手本に見える `readBytesWindow` からは意図的にコピー *していない* —
 * あちらは読み取り後に `size`/`mtimeMs` の一致をいまだに要求しており、そのチェックは、活発に
 * 書き込まれているログのすべてのページで失敗するという理由で `e784e6d` がまさに緩めたものだから。
 * 【補足】手順:
 *   1. カーソルをデコードし、open → fstat で lstat 時と同一ファイルか、カーソルが同じファイル
 *      （dev/ino/サイズ）向けかを確認
 *   2. 先頭 BINARY_PROBE_BYTES を読んでバイナリ判定
 *   3. core の readTextCursorFromHandle でオフセットから読み取り（エラーは一旦保留）
 *   4. 読み取り後の fstat と、close 後の lstat で差し替え・縮小がないか確認
 *   5. 保留したエラーを FsError に変換して投げる。成功なら次カーソルを生成して返す
 */
async function readTextCursorWindowFromResolvedFile(
  p: ResolvedPath,
  pre: Awaited<ReturnType<typeof fsp.lstat>>,
  opts: ReadTextOptions,
  lowFs: StandardFileSystemService,
): Promise<TextReadOutcome> {
  const cursor = decodeTextCursor(opts.cursor as string);
  const fh = await fsp.open(p as string, 'r');
  let opened: Awaited<ReturnType<typeof fh.stat>> | undefined;
  let afterRead: Awaited<ReturnType<typeof fh.stat>> | undefined;
  let window:
    | Awaited<ReturnType<StandardFileSystemService['readTextCursorFromHandle']>>
    | undefined;
  let primaryError: unknown;
  let hasPrimaryError = false;
  try {
    opened = await fh.stat();
    assertSameFile(pre, opened, p as string, 'read');
    assertStreamWindowStable(pre, opened, p, 'file changed before read');
    assertCursorMatchesFile(cursor, opened, p as string);

    try {
      const probe = Buffer.alloc(Math.min(BINARY_PROBE_BYTES, opened.size));
      if (probe.length > 0) {
        const { bytesRead } = await fh.read(probe, 0, probe.length, 0);
        if (looksBinary(probe.subarray(0, bytesRead))) {
          throw new FsError('binary_file', `binary file: ${p}`, {
            hint: 'use readBytes for binary content',
          });
        }
      }

      window = await lowFs.readTextCursorFromHandle({
        fileHandle: fh,
        startOffset: cursor.off,
        fileSize: opened.size,
        maxOutputBytes: opts.maxBytes ?? MAX_READ_BYTES,
        maxSnapBytes: MAX_TEXT_SCAN_BYTES,
        ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
      });
    } catch (err) {
      // 【補足】読み取り中のエラーはすぐに投げず保留する。先に下の安定性チェックを行い、
      // 「ファイルが途中で変わった」ことが原因なら、そちら（hash_mismatch 等）を優先して報告するため。
      hasPrimaryError = true;
      primaryError = err;
    }

    afterRead = await fh.stat();
  } finally {
    await fh.close();
  }

  if (opened === undefined || afterRead === undefined) {
    throw new FsError('internal_error', `failed to stat opened file: ${p}`);
  }
  const post = await fsp.lstat(p as string);
  if (post.isSymbolicLink()) {
    throw new FsError(
      'symlink_escape',
      `path was replaced with a symlink during read: ${p}`,
      { hint: 'TOCTOU swap detected via post-read lstat' },
    );
  }
  assertSameFile(opened, afterRead, p as string, 'read');
  assertStreamWindowStable(opened, afterRead, p, 'file changed during read');
  assertSameFile(opened, post, p as string, 'read');
  assertStreamWindowStable(opened, post, p, 'file changed during read');

  if (hasPrimaryError) {
    if (primaryError instanceof LargeNonUtf8TextError) {
      throw new FsError('binary_file', primaryError.message, {
        cause: primaryError,
        hint: 'convert the file to UTF-8, or use readBytes for the raw bytes',
      });
    }
    // The offset is malformed, not the file oversized — a cursor this daemon
    // issued always lands on a line start.
    // 日本語: 問題はファイルが大きすぎることではなくオフセットの不正 — このデーモンが発行したカーソルは必ず行頭を指す。
    if (primaryError instanceof CursorNotAtLineBoundaryError) {
      throw new FsError('parse_error', primaryError.message, {
        cause: primaryError,
        hint: 'pass a cursor returned by a previous read',
      });
    }
    throw primaryError;
  }
  if (window === undefined) {
    throw new FsError(
      'internal_error',
      `cursor text read returned no result: ${p}`,
    );
  }

  const meta: TextReadOutcome['meta'] = {
    encoding: window.encoding,
    bom: window.bom,
    lineEnding: window.lineEnding,
    sizeBytes: opened.size,
    truncated: true,
    hasMore:
      window.nextOffset !== undefined || window.truncatedByBytes === true,
  };
  if (window.nextOffset !== undefined) {
    meta.nextCursor = encodeTextCursor({
      off: window.nextOffset,
      size: opened.size,
      dev: String(opened.dev),
      ino: String(opened.ino),
    });
  }
  return { content: window.content, meta };
}

// 【補足】MAX_READ_BYTES を超える大きなファイルの行/バイト窓をストリームで読む。
// 構造は readTextCursorWindowFromResolvedFile と同じ（fd 束縛の TOCTOU 検査・エラー保留）だが、
// 開始位置は行番号で指定され、core の readTextFileFromHandle が 0 バイト目から走査して求める。
// 走査量は MAX_TEXT_SCAN_BYTES で打ち切られ、超えると file_too_large（カーソル利用を促す）。
async function readLargeTextWindowFromResolvedFile(
  p: ResolvedPath,
  pre: Awaited<ReturnType<typeof fsp.lstat>>,
  opts: ReadTextOptions,
  lowFs: StandardFileSystemService,
): Promise<TextReadOutcome> {
  const fh = await fsp.open(p as string, 'r');
  let opened: Awaited<ReturnType<typeof fh.stat>> | undefined;
  let afterRead: Awaited<ReturnType<typeof fh.stat>> | undefined;
  let result:
    | Awaited<ReturnType<StandardFileSystemService['readTextFileFromHandle']>>
    | undefined;
  let primaryError: unknown;
  let hasPrimaryError = false;
  try {
    opened = await fh.stat();
    assertSameFile(pre, opened, p as string, 'read');
    assertStreamWindowStable(pre, opened, p, 'file changed before read');

    try {
      const probe = Buffer.alloc(Math.min(BINARY_PROBE_BYTES, opened.size));
      if (probe.length > 0) {
        const { bytesRead } = await fh.read(probe, 0, probe.length, 0);
        if (looksBinary(probe.subarray(0, bytesRead))) {
          throw new FsError('binary_file', `binary file: ${p}`, {
            hint: 'use readBytes for binary content',
          });
        }
      }

      result = await lowFs.readTextFileFromHandle({
        fileHandle: fh,
        fileSize: opened.size,
        limit: opts.limit ?? Number.POSITIVE_INFINITY,
        line: opts.line !== undefined ? opts.line - 1 : 0,
        maxOutputBytes: opts.maxBytes ?? MAX_READ_BYTES,
        maxScanBytes: MAX_TEXT_SCAN_BYTES,
      });
    } catch (err) {
      hasPrimaryError = true;
      primaryError = err;
    }

    afterRead = await fh.stat();
  } finally {
    await fh.close();
  }

  if (opened === undefined || afterRead === undefined) {
    throw new FsError('internal_error', `failed to stat opened file: ${p}`);
  }
  const post = await fsp.lstat(p as string);
  if (post.isSymbolicLink()) {
    throw new FsError(
      'symlink_escape',
      `path was replaced with a symlink during read: ${p}`,
      { hint: 'TOCTOU swap detected via post-read lstat' },
    );
  }
  assertSameFile(opened, afterRead, p as string, 'read');
  assertStreamWindowStable(opened, afterRead, p, 'file changed during read');
  assertSameFile(opened, post, p as string, 'read');
  assertStreamWindowStable(opened, post, p, 'file changed during read');

  if (hasPrimaryError) {
    // An encoding the text route can't represent is the same class of refusal
    // as sniffed-binary content, and `binary_file` already tells clients to
    // fall back to `readBytes`.
    // 日本語: テキストのルートで表現できないエンコーディングは、バイナリと判定された内容と同じ種類の拒否であり、
    // `binary_file` は既にクライアントに `readBytes` へのフォールバックを促している。
    if (primaryError instanceof LargeNonUtf8TextError) {
      throw new FsError('binary_file', primaryError.message, {
        cause: primaryError,
        hint: 'convert the file to UTF-8, or use readBytes for the raw bytes',
      });
    }
    if (primaryError instanceof TextScanBudgetExceededError) {
      throw new FsError('file_too_large', primaryError.message, {
        cause: primaryError,
        hint: `line offsets are resolved by scanning from byte 0 and stop after ${MAX_TEXT_SCAN_BYTES} bytes; page with the cursor from a shallower read to reach this offset in O(1), or use readBytes for raw bytes`,
      });
    }
    throw primaryError;
  }
  if (result === undefined) {
    throw new FsError(
      'internal_error',
      `large text range read returned no result: ${p}`,
    );
  }
  const content = result.content;
  const readMeta = result._meta;

  const meta: TextReadOutcome['meta'] = {
    encoding: readMeta?.encoding,
    bom: readMeta?.bom,
    lineEnding: readMeta?.lineEnding ?? detectLineEnding(content),
    // Size as of `open`, not as of now: it describes the snapshot the
    // returned window was cut from. A file that grew during the read
    // reports the smaller, consistent number.
    // 日本語: 現在ではなく `open` 時点のサイズ。返した窓の切り出し元となったスナップショットを表す。
    // 読み取り中に伸びたファイルは、小さい方の一貫した値を報告する。
    sizeBytes: opened.size,
    truncated: true,
    hasMore:
      readMeta?.nextByteOffset !== undefined ||
      readMeta?.truncatedByBytes === true,
  };
  if (readMeta?.nextByteOffset !== undefined) {
    meta.nextCursor = encodeTextCursor({
      off: readMeta.nextByteOffset,
      size: opened.size,
      dev: String(opened.dev),
      ino: String(opened.ino),
    });
  }
  if (
    readMeta?.originalLineCountExact === true &&
    readMeta?.originalLineCount !== undefined
  ) {
    meta.originalLineCount = readMeta.originalLineCount;
  }
  return { content, meta };
}

// 【補足】ファイル全体を「安定した 1 つのスナップショット」として読む。
// open 後の fstat、読み取り後の fstat、close 前の lstat の 3 点で、同一ファイルかつ
// size/mtime が不変であることを要求する（スナップショット読み取りは全体を返すため厳格な等価チェック）。
// 変化を検出したら再試行可能な hash_mismatch を投げる。
async function readStableRegularFileBuffer(
  p: string,
  pre: Awaited<ReturnType<typeof fsp.lstat>>,
): Promise<Buffer> {
  const fh = await fsp.open(p, 'r');
  let opened: Awaited<ReturnType<typeof fh.stat>> | undefined;
  try {
    opened = await fh.stat();
    assertSameFile(pre, opened, p, 'read');
    if (opened.size > MAX_READ_BYTES) {
      throw new FsError(
        'file_too_large',
        `file of ${opened.size} bytes exceeds read cap of ${MAX_READ_BYTES} bytes`,
        {
          hint: 'use a finite line limit for large UTF-8 text, or readBytes for explicit byte-windowed access',
        },
      );
    }
    const out = Buffer.alloc(opened.size);
    let offset = 0;
    // 【補足】fh.read は要求量より少なく返すことがある（short read）ので、埋まるまでループする。
    while (offset < opened.size) {
      const read = await fh.read(out, offset, opened.size - offset, offset);
      if (read.bytesRead === 0) break;
      offset += read.bytesRead;
    }
    const afterRead = await fh.stat();
    assertSameFile(opened, afterRead, p, 'read');
    if (
      afterRead.size !== opened.size ||
      afterRead.mtimeMs !== opened.mtimeMs
    ) {
      throw new FsError('hash_mismatch', `file changed during read: ${p}`, {
        hint: 'retry after re-reading the latest file hash',
      });
    }
    const post = await fsp.lstat(p);
    assertSameFile(pre, post, p, 'read');
    if (post.size !== opened.size || post.mtimeMs !== opened.mtimeMs) {
      throw new FsError('hash_mismatch', `file changed during read: ${p}`, {
        hint: 'retry after re-reading the latest file hash',
      });
    }
    return offset === out.length ? out : out.subarray(0, offset);
  } finally {
    await fh.close();
  }
}

// 【補足】デコード済みテキストを '\n' で分割し、[startLine, startLine+limit) の行を切り出す。
// 次ページのカーソル計算用に、開始行の UTF-8 バイトオフセットも求める（各行のバイト長 + 改行 1 バイト）。
function sliceDecodedText(
  content: string,
  startLine: number,
  limit: number,
): {
  content: string;
  originalLineCount: number;
  /** Byte offset of `startLine` within the decoded text (BOM excluded). （デコード済みテキスト内での `startLine` のバイトオフセット。BOM は含まない） */
  startByteOffset: number;
  /** Index just past the last returned line. （返した最後の行の直後のインデックス） */
  endLine: number;
} {
  const lines = content.split('\n');
  const originalLineCount = lines.length;
  const endLine = Math.min(startLine + limit, originalLineCount);
  const actualStartLine = Math.min(startLine, originalLineCount);
  let startByteOffset = 0;
  for (let i = 0; i < actualStartLine; i++) {
    startByteOffset += Buffer.byteLength(lines[i]!, 'utf-8') + 1;
  }
  return {
    content: lines.slice(actualStartLine, endLine).join('\n'),
    originalLineCount,
    startByteOffset,
    endLine,
  };
}

// 【補足】バイナリ判定のヒューリスティック。
//   1. Unicode の BOM（UTF-32 LE/BE, UTF-8, UTF-16 LE/BE）で始まればテキスト扱い
//      （UTF-16 は NUL バイトを多く含むため、BOM を先に見ないと誤判定する）
//   2. 先頭 4096 バイトに NUL があればバイナリ
//   3. 制御文字（タブ・改行など 9〜13 を除く 32 未満）の割合が 30% を超えればバイナリ
function looksBinary(buf: Buffer): boolean {
  if (buf.length === 0) return false;
  const bomProbe = buf.subarray(0, Math.min(4, buf.length));
  const hasUnicodeBom =
    (bomProbe.length >= 4 &&
      ((bomProbe[0] === 0xff &&
        bomProbe[1] === 0xfe &&
        bomProbe[2] === 0x00 &&
        bomProbe[3] === 0x00) ||
        (bomProbe[0] === 0x00 &&
          bomProbe[1] === 0x00 &&
          bomProbe[2] === 0xfe &&
          bomProbe[3] === 0xff))) ||
    (bomProbe.length >= 3 &&
      bomProbe[0] === 0xef &&
      bomProbe[1] === 0xbb &&
      bomProbe[2] === 0xbf) ||
    (bomProbe.length >= 2 &&
      ((bomProbe[0] === 0xff && bomProbe[1] === 0xfe) ||
        (bomProbe[0] === 0xfe && bomProbe[1] === 0xff)));
  if (hasUnicodeBom) return false;

  const sampleLength = Math.min(4096, buf.length);
  let nonPrintableCount = 0;
  for (let i = 0; i < sampleLength; i++) {
    if (buf[i] === 0) return true;
    if (buf[i] < 9 || (buf[i] > 13 && buf[i] < 32)) {
      nonPrintableCount++;
    }
  }
  return nonPrintableCount / sampleLength > 0.3;
}

// 【補足】既存ファイルのメタ（エンコーディング・BOM・改行・ハッシュ）を読み、expectedHash があれば照合する。
// writeTextAtomic(replace) と writeTextOverwrite から、書き戻し時の形式保持のために呼ばれる。
async function readExistingTextMeta(
  p: ResolvedPath,
  expectedHash?: ContentHash,
): Promise<ReadMeta> {
  const snapshot = await readTextSnapshotFromResolvedFile(p);
  if (expectedHash !== undefined && snapshot.meta.hash !== expectedHash) {
    throw new FsError(
      'hash_mismatch',
      `expected ${expectedHash}, found ${snapshot.meta.hash}`,
      { hint: 're-read the file and retry with the latest hash' },
    );
  }
  return snapshot.meta;
}

// 【補足】書き込み時の形式を決める。優先順位は「呼び出し側の明示指定 → 既存ファイルの形式 → 既定値
// （utf-8 / BOM なし / lf）」。`??` は左辺が null/undefined のときだけ右辺を使う演算子
// （`||` と違い false や空文字は採用される）。`Partial<T>` は T の全プロパティを省略可能にした型。
function mergeWriteMeta(
  existing: Partial<ReadMeta> | undefined,
  opts: Partial<WriteTextAtomicOptions>,
): ReadMeta {
  return {
    encoding: opts.encoding ?? existing?.encoding ?? 'utf-8',
    bom: opts.bom ?? existing?.bom ?? false,
    lineEnding: opts.lineEnding ?? existing?.lineEnding ?? 'lf',
  };
}

// 【補足】テキストを指定のエンコーディング/BOM/改行コードでバイト列にエンコードし、
// 共通のアトミック公開処理（atomicPublishResolvedFile）に渡す。
async function atomicWriteTextResolvedFile(
  input: AtomicWriteTextInput,
): Promise<AtomicWriteTextOutcome> {
  const buf = await encodeTextFileContentAsync(
    input.target,
    input.content,
    buildWriteMeta(input.meta),
  );
  // Text writes keep the `MAX_WRITE_BYTES` policy. The byte upload path
  // validates its own buffer against `MAX_UPLOAD_BYTES` before calling the
  // shared publisher, so the two policies stay distinct.
  // 日本語: テキスト書き込みは `MAX_WRITE_BYTES` の方針を維持する。バイトのアップロード経路は共有の公開処理を
  // 呼ぶ前に自前のバッファを `MAX_UPLOAD_BYTES` で検証するので、2 つの方針は区別されたままになる。
  // 【補足】エンコード後（例: UTF-16 や CRLF 変換で増える）のサイズで再検査している点に注意。
  enforceWriteSize(buf.length);
  return atomicPublishResolvedFile({
    target: input.target,
    buf,
    mode: input.mode,
    expectedHash: input.expectedHash,
    newFileModeBits: input.newFileModeBits,
    assertGenerationOpen: input.assertGenerationOpen,
  });
}

/**
 * Ensure `target` exists as a real directory (never a symlink). With
 * `recursive`, walk up to the deepest existing ancestor and create each
 * missing component one at a time, verifying with `lstat` immediately after
 * each `mkdir` — and checking each component's parent before the next
 * `mkdir` — so a symlink swapped in mid-creation is rejected instead of
 * followed. `target` must already be resolved within the workspace; the
 * caller holds the path lock.
 *
 * 日本語
 * `target` が実在のディレクトリ（決してシンボリックリンクではない）として存在することを保証する。
 * `recursive` の場合は、存在する最も深い祖先まで遡り、欠けている要素を 1 つずつ作成する。
 * 各 `mkdir` の直後に `lstat` で検証し、次の `mkdir` の前に各要素の親も確認するので、作成途中に
 * 差し替えられたシンボリックリンクは辿らずに拒否する。`target` はワークスペース内に解決済みで
 * なければならず、呼び出し側がパスロックを保持している。
 */
async function ensureResolvedDirectory(
  target: string,
  opts: {
    recursive: boolean;
    assertGenerationOpen: () => void;
  },
): Promise<void> {
  const assertRealDirectory = async (p: string): Promise<void> => {
    const st = await fsp.lstat(p);
    if (st.isSymbolicLink()) {
      throw new FsError('symlink_escape', `directory path is a symlink: ${p}`, {
        hint: 're-resolve the target after detecting symlink swaps',
      });
    }
    if (!st.isDirectory()) {
      throw new FsError(
        'parse_error',
        `path exists and is not a directory: ${p}`,
      );
    }
  };
  // `lstat` does not follow the FINAL component, so the per-component
  // re-check above cannot see a symlink swapped into an intermediate
  // ancestor mid-creation; reject one before the next `mkdir` would
  // create through it.
  // 日本語: `lstat` は *最後の* 要素を辿らないだけなので、上の要素ごとの再検査では、作成途中に中間の祖先へ
  // 差し替えられたシンボリックリンクは見えない。次の `mkdir` がそれを経由して作成してしまう前に拒否する。
  const assertParentNotSymlink = async (p: string): Promise<void> => {
    const parent = path.dirname(p);
    const st = await fsp.lstat(parent);
    if (st.isSymbolicLink()) {
      throw new FsError(
        'symlink_escape',
        `directory parent is a symlink: ${parent}`,
        { hint: 're-resolve the target after detecting symlink swaps' },
      );
    }
  };
  // 【補足】既にディレクトリとして存在すれば何もしない。ENOENT 以外の失敗はそのまま投げる。
  try {
    await assertRealDirectory(target);
    return;
  } catch (err) {
    if (isFsError(err)) throw err;
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  if (!opts.recursive) {
    opts.assertGenerationOpen();
    await assertParentNotSymlink(target);
    try {
      await fsp.mkdir(target, { mode: 0o755 });
    } catch (err) {
      // Lost a create race; the winner may be a directory we can reuse.
      // 日本語: 作成競争に負けた。勝者が作ったものは再利用できるディレクトリかもしれない（直後の検査で確認する）。
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    await assertRealDirectory(target);
    return;
  }
  // 【補足】再帰作成: 対象から親へ遡りながら存在しない要素を集め（深い順）、
  // reverse() で浅い順に並べ替えてから 1 つずつ mkdir する。
  const missing: string[] = [];
  let current = target;
  while (true) {
    try {
      await assertRealDirectory(current);
      break;
    } catch (err) {
      if (isFsError(err)) throw err;
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      missing.push(current);
      const parent = path.dirname(current);
      if (parent === current) throw err;
      current = parent;
    }
  }
  for (const entry of missing.reverse()) {
    opts.assertGenerationOpen();
    await assertParentNotSymlink(entry);
    try {
      await fsp.mkdir(entry, { mode: 0o755 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    await assertRealDirectory(entry);
  }
}

/**
 * Shared atomic temp+publish core. `buf` MUST already be size-validated by
 * the caller against its own policy (`MAX_WRITE_BYTES` for text,
 * `MAX_UPLOAD_BYTES` for binary uploads). This function does not re-check
 * size; it only handles the filesystem mechanics: parent validation, temp
 * reservation, precondition checks, generation gating, and publication.
 *
 * 日本語
 * 共有のアトミックな「tmp + 公開」の中核。`buf` は呼び出し側が自身の方針（テキストなら
 * `MAX_WRITE_BYTES`、バイナリアップロードなら `MAX_UPLOAD_BYTES`）で既にサイズ検証済みで
 * なければならない。この関数はサイズを再検査せず、ファイルシステム上の手順だけを扱う:
 * 親の検証、tmp ファイルの確保、事前条件の検査、ジェネレーションのゲート、公開。
 * 【補足】手順:
 *   1. 親ディレクトリが実ディレクトリ（シンボリックリンクでない）か確認
 *   2. 同じディレクトリに `.<basename>.<pid>.<乱数>.tmp` を排他作成（'wx'）して内容を書き fsync
 *   3. 対象の事前条件を確認（create: 不在 / replace: ハッシュ一致 / overwrite: 通常ファイルか不在）
 *   4. tmp のモードを既存ファイルのモード（新規なら方針のモード）に合わせる
 *   5. tmp が差し替えられていないか確認 → ジェネレーション確認
 *   6. create は link による no-clobber 公開、それ以外は rename で置き換え
 *   7. 親ディレクトリを fsync（rename の永続化）。失敗時は tmp を削除して元のエラーを投げる
 * 同じディレクトリに tmp を作るのは、rename が同一ファイルシステム内でのみアトミックなため。
 */
async function atomicPublishResolvedFile(input: {
  target: string;
  buf: Buffer;
  mode: WriteMode;
  expectedHash?: ContentHash;
  /**
   * Mode bits for a NEW target. Existing targets preserve their on-disk
   * mode regardless. Undefined falls back to the owner-only `0o600`
   * default (`OWNER_ONLY_NEW_FILE_MODE`).
   *
   * 日本語
   * 新規作成する対象のモードビット。既存の対象はこれに関係なくディスク上のモードを保持する。
   * undefined なら所有者のみの `0o600` 既定値（`OWNER_ONLY_NEW_FILE_MODE`）にフォールバックする。
   */
  newFileModeBits?: number;
  assertGenerationOpen?: () => void;
}): Promise<AtomicWriteTextOutcome> {
  const target = input.target;
  const parent = path.dirname(target);
  const parentStat = await fsp.lstat(parent);
  // Defense-in-depth against a parent-symlink swap. A full fix requires
  // parent-fd / `openat`-style publish, which Node stdlib does not expose.
  // This guard at least surfaces an obviously-swapped parent before we open
  // the temp file or rename through it.
  // 日本語: 親のシンボリックリンク差し替えに対する多層防御。完全な対策には親ディレクトリの fd を使った
  // `openat` 方式の公開が必要だが、Node の標準ライブラリはそれを公開していない。このガードは少なくとも、
  // tmp ファイルを開いたりそれ経由で rename したりする前に、明らかに差し替えられた親を検出する。
  if (parentStat.isSymbolicLink()) {
    throw new FsError('symlink_escape', `parent path is a symlink: ${parent}`, {
      hint: 're-resolve the target after detecting parent-symlink swaps',
    });
  }
  if (!parentStat.isDirectory()) {
    throw new FsError(
      'parse_error',
      `parent path is not a directory: ${parent}`,
    );
  }
  const tmpSuffix = `.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  // The temp name is `.<basename><suffix>`. When the target basename is itself
  // near the filesystem NAME_MAX (255 bytes) — a 255-byte upload, say — the
  // untruncated temp name would exceed it and `open()` would fail ENAMETOOLONG
  // before the atomic publish could run. Cap the basename portion (UTF-8-safe).
  // 日本語: tmp の名前は `.<basename><suffix>`。対象の basename 自体がファイルシステムの NAME_MAX（255 バイト）に
  // 近い場合 — 例えば 255 バイト名のアップロード — 切り詰めない tmp 名はそれを超え、アトミック公開が走る前に
  // `open()` が ENAMETOOLONG で失敗する。basename 部分を（UTF-8 として安全に）上限内に切り詰める。
  const tmpNameMaxBytes = 255;
  const tmpBaseMaxBytes =
    tmpNameMaxBytes - 1 - Buffer.byteLength(tmpSuffix, 'utf-8');
  let tmpBase = path.basename(target);
  if (Buffer.byteLength(tmpBase, 'utf-8') > tmpBaseMaxBytes) {
    tmpBase = safeUtf8Truncate(
      Buffer.from(tmpBase, 'utf-8'),
      tmpBaseMaxBytes,
    ).toString('utf-8');
  }
  const tmpPath = path.join(parent, `.${tmpBase}${tmpSuffix}`);
  let tempLive = false;
  let tempHandle: Awaited<ReturnType<typeof fsp.open>> | undefined;
  let tempStat: Awaited<ReturnType<typeof fsp.lstat>> | undefined;
  try {
    tempHandle = await reserveTempFile(tmpPath);
    tempLive = true;
    const written = await writeBufferToTemp({
      tmpPath,
      buf: input.buf,
      handle: tempHandle,
    });
    tempStat = written.stat;
    const targetState = await assertAtomicTargetPrecondition({
      target,
      mode: input.mode,
      expectedHash: input.expectedHash,
    });
    // Existing targets preserve their on-disk mode; NEW targets get the
    // caller's policy bits (umask-following `0o666 & ~umask` under the
    // `system` policy) or the owner-only `0o600` default.
    // 日本語: 既存の対象はディスク上のモードを保持し、新規の対象は呼び出し側の方針のビット（`system` 方針なら
    // umask に従う `0o666 & ~umask`）か、所有者のみの `0o600` 既定値を得る。
    await chmodHandleBestEffort(
      tempHandle,
      targetState.mode ?? input.newFileModeBits ?? OWNER_ONLY_NEW_FILE_MODE,
    );
    await assertTempPathMatchesStat(tmpPath, tempStat);
    await tempHandle.close();
    tempHandle = undefined;
    await assertTempPathMatchesStat(tmpPath, tempStat);
    input.assertGenerationOpen?.();
    if (input.mode === 'create') {
      await publishCreateNoClobber(tmpPath, target);
    } else {
      await renameWithRetryLocal(tmpPath, target, 3, 50);
    }
    tempLive = false;
    await fsyncParentDirBestEffort(parent);
    return written;
  } catch (err) {
    await tempHandle?.close().catch(() => undefined);
    if (tempLive) {
      try {
        await fsp.unlink(tmpPath);
      } catch {
        // Best-effort cleanup; preserve the original failure.
        // 日本語: ベストエフォートの後始末。元の失敗を保持する（ここでの失敗で上書きしない）。
      }
    }
    throw err;
  }
}

// 【補足】tmp ファイルを 'wx'（存在すれば失敗する排他作成）・0o600 で開く。
// 既存ファイルやシンボリックリンクを開いてしまうことを防ぐ。
async function reserveTempFile(
  tmpPath: string,
): Promise<Awaited<ReturnType<typeof fsp.open>>> {
  return fsp.open(tmpPath, 'wx', 0o600);
}

/**
 * Write an already-validated buffer to the reserved temp handle and verify
 * the handle still names the same regular file. Shared by the text and
 * binary publishers; size policy is enforced by the caller, not here.
 *
 * 日本語
 * 検証済みのバッファを確保済みの tmp ハンドルに書き込み、そのハンドルが今も同じ通常ファイルを
 * 指していることを確認する。テキストとバイナリの公開処理で共有され、サイズ方針はここではなく
 * 呼び出し側が強制する。
 */
async function writeBufferToTemp(input: {
  tmpPath: string;
  buf: Buffer;
  handle: Awaited<ReturnType<typeof fsp.open>>;
}): Promise<AtomicWriteTextOutcome> {
  await input.handle.writeFile(input.buf);
  await syncHandleBestEffort(input.handle);
  const st = await fsp.lstat(input.tmpPath);
  const opened = await input.handle.stat();
  assertSameFile(opened, st, input.tmpPath, 'write');
  if (st.isSymbolicLink()) {
    throw new FsError(
      'symlink_escape',
      `temporary path became a symlink: ${input.tmpPath}`,
      { hint: 'temp-file race detected before final rename' },
    );
  }
  if (!st.isFile()) {
    throw new FsError(
      'parse_error',
      `temporary path is not a regular file: ${input.tmpPath}`,
    );
  }
  return { sizeBytes: input.buf.length, hash: hashBuffer(input.buf), stat: st };
}

// 【補足】create モードの事前条件: 対象が存在しない（ENOENT）ことを確認する。
// 存在すれば file_already_exists、シンボリックリンクなら symlink_escape。
async function assertCreateTargetAbsent(target: string): Promise<void> {
  try {
    const st = await fsp.lstat(target);
    if (st.isSymbolicLink()) {
      throw new FsError(
        'symlink_escape',
        `path is a symlink and cannot be created over: ${target}`,
        { hint: 'remove the symlink or resolve the target explicitly' },
      );
    }
    throw new FsError('file_already_exists', `file already exists: ${target}`);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return;
    throw err;
  }
}

// 【補足】公開直前の対象の事前条件チェック。戻り値の mode は既存ファイルのパーミッションビットで、
// tmp ファイルに同じモードを付けるために使う（新規なら undefined）。
async function assertAtomicTargetPrecondition(input: {
  target: string;
  mode: WriteMode;
  expectedHash?: ContentHash;
}): Promise<{ mode?: number }> {
  if (input.mode === 'create') {
    await assertCreateTargetAbsent(input.target);
    return {};
  }
  if (input.mode === 'overwrite') {
    // Tolerate missing target (new file path); reject symlinks and
    // non-regular files (parity with 'replace'). When the target
    // exists, return its mode so the caller can preserve it on the
    // temp file before rename.
    // 日本語: 対象が存在しないこと（新規ファイルのパス）は許容し、シンボリックリンクと通常ファイル以外は
    // 拒否する（'replace' と同等）。対象が存在する場合はそのモードを返し、呼び出し側が rename 前に
    // tmp ファイルへ同じモードを設定できるようにする。
    let pre: Awaited<ReturnType<typeof fsp.lstat>>;
    try {
      pre = await fsp.lstat(input.target);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return {};
      }
      throw err;
    }
    if (pre.isSymbolicLink()) {
      throw new FsError(
        'symlink_escape',
        `path is a symlink and cannot be overwritten atomically: ${input.target}`,
        {
          hint: 're-resolve the target file instead of writing through a link',
        },
      );
    }
    if (!pre.isFile()) {
      throw new FsError(
        'parse_error',
        `path is not a regular file: ${input.target}`,
      );
    }
    // 【補足】`& 0o7777` でファイル種別ビットを除き、パーミッション（setuid/setgid/sticky 含む）だけを取り出す。
    return { mode: pre.mode & 0o7777 };
  }
  // 【補足】ここから replace モード: 公開直前にディスク上のハッシュを再計算し、expectedHash と照合する。
  // writeTextAtomic でもロック取得後に照合済みだが、ロック外の外部プロセスによる変更をここで最終確認する。
  if (!isContentHash(input.expectedHash)) {
    throw new FsError(
      'parse_error',
      'expectedHash is required when mode is "replace"',
    );
  }
  const pre = await fsp.lstat(input.target);
  if (pre.isSymbolicLink()) {
    throw new FsError(
      'symlink_escape',
      `path is a symlink and cannot be replaced atomically: ${input.target}`,
      { hint: 're-resolve the target file instead of writing through a link' },
    );
  }
  if (!pre.isFile()) {
    throw new FsError(
      'parse_error',
      `path is not a regular file: ${input.target}`,
    );
  }
  const actual = await hashRegularFileAtPath(input.target, pre);
  if (actual !== input.expectedHash) {
    throw new FsError(
      'hash_mismatch',
      `expected ${input.expectedHash}, found ${actual}`,
      { hint: 're-read the file and retry with the latest hash' },
    );
  }
  return { mode: pre.mode & 0o7777 };
}

// 【補足】ファイル全体を 64 KiB ずつ読みながら sha256 を計算する（全体をメモリに載せない）。
// 前後で同一ファイルかつ size/mtime 不変であることを確認し、変化があれば hash_mismatch。
async function hashRegularFileAtPath(
  p: string,
  pre: Awaited<ReturnType<typeof fsp.lstat>>,
): Promise<ContentHash> {
  const fh = await fsp.open(p, 'r');
  const hash = createHash('sha256');
  let opened: Awaited<ReturnType<typeof fh.stat>> | undefined;
  try {
    opened = await fh.stat();
    assertSameFile(pre, opened, p, 'read');
    const buf = Buffer.allocUnsafe(64 * 1024);
    let offset = 0;
    while (offset < opened.size) {
      const read = await fh.read(
        buf,
        0,
        Math.min(buf.length, opened.size - offset),
        offset,
      );
      if (read.bytesRead === 0) break;
      hash.update(buf.subarray(0, read.bytesRead));
      offset += read.bytesRead;
    }
  } finally {
    await fh.close();
  }
  if (opened === undefined) {
    throw new FsError('internal_error', `failed to stat opened file: ${p}`);
  }
  const post = await fsp.lstat(p);
  assertSameFile(pre, post, p, 'read');
  if (post.size !== opened.size || post.mtimeMs !== opened.mtimeMs) {
    throw new FsError('hash_mismatch', `file changed during hash: ${p}`, {
      hint: 'retry after re-reading the latest file hash',
    });
  }
  return `sha256:${hash.digest('hex')}`;
}

function hashBuffer(buf: Buffer): ContentHash {
  return `sha256:${createHash('sha256').update(buf).digest('hex')}`;
}

// 【補足】2 つの stat 結果が同じファイル（デバイス番号 dev と inode 番号 ino が一致）を指すかを確認する。
// パス名が途中で別ファイルに差し替えられた TOCTOU 攻撃を検出する中心的なヘルパー。
// dev/ino のいずれかが 0 の場合は比較を諦めて通す（【推測】Windows の一部ファイルシステム等で取得できないケースへの配慮）。
// 【補足】`0n` は bigint リテラル。bigint: true で lstat した値と number の値を toBigInt で揃えて比較している。
function assertSameFile(
  pre: { dev: number | bigint; ino: number | bigint },
  post: { dev: number | bigint; ino: number | bigint },
  p: string,
  intent: Intent,
): void {
  const preDev = toBigInt(pre.dev);
  const postDev = toBigInt(post.dev);
  const preIno = toBigInt(pre.ino);
  const postIno = toBigInt(post.ino);
  if (
    preDev !== 0n &&
    postDev !== 0n &&
    preIno !== 0n &&
    postIno !== 0n &&
    (preDev !== postDev || preIno !== postIno)
  ) {
    throw new FsError('symlink_escape', `path changed during ${intent}: ${p}`, {
      hint: 'TOCTOU swap detected via device/inode comparison',
    });
  }
}

function toBigInt(value: number | bigint): bigint {
  return typeof value === 'bigint' ? value : BigInt(value);
}

async function syncHandleBestEffort(
  fh: Awaited<ReturnType<typeof fsp.open>>,
): Promise<void> {
  try {
    await fh.sync();
  } catch {
    // Some platforms/filesystems reject fsync on temporary files.
    // 日本語: 一部のプラットフォーム/ファイルシステムは tmp ファイルへの fsync を拒否する。
  }
}

// 【補足】親ディレクトリを fsync し、rename/link によるディレクトリエントリの変更をディスクに永続化する
// （電源断の後に新しい名前が消えるのを防ぐ）。
async function fsyncParentDirBestEffort(parent: string): Promise<void> {
  let fh: Awaited<ReturnType<typeof fsp.open>> | undefined;
  try {
    fh = await fsp.open(parent, 'r');
    await fh.sync();
  } catch {
    // Windows and some filesystems do not support directory fsync.
    // 日本語: Windows や一部のファイルシステムはディレクトリの fsync をサポートしない。
  } finally {
    await fh?.close().catch(() => undefined);
  }
}

async function chmodHandleBestEffort(
  fh: Awaited<ReturnType<typeof fsp.open>>,
  mode: number,
): Promise<void> {
  try {
    await fh.chmod(mode);
  } catch {
    // Not all filesystems support POSIX permission bits.
    // 日本語: すべてのファイルシステムが POSIX のパーミッションビットをサポートするわけではない。
  }
}

// 【補足】tmp ファイルのパス名が、書き込み時に確認したのと同じ通常ファイルを今も指しているかを確認する
// （rename/link で公開する直前に、tmp が別物に差し替えられていないことを保証する）。
async function assertTempPathMatchesStat(
  tmpPath: string,
  expected: Awaited<ReturnType<typeof fsp.lstat>>,
): Promise<void> {
  const st = await fsp.lstat(tmpPath);
  if (st.isSymbolicLink()) {
    throw new FsError(
      'symlink_escape',
      `temporary path is a symlink: ${tmpPath}`,
      {
        hint: 'temp-file race detected before final rename',
      },
    );
  }
  if (!st.isFile()) {
    throw new FsError(
      'parse_error',
      `temporary path is not a regular file: ${tmpPath}`,
    );
  }
  assertSameFile(expected, st, tmpPath, 'write');
}

// POSIX `rename(src, dest)` overwrites an existing regular file,
// which would silently break the public `mode: 'create'` contract
// if an external process raced us between the absence check and
// the publish. `link()` is the portable no-clobber publish: it
// returns `EEXIST` atomically when `dest` already exists, on both
// POSIX filesystems and NTFS. The early `assertCreateTargetAbsent`
// stays in place to give friendlier `symlink_escape` /
// `file_already_exists` errors on the non-racing path; this is the
// hard guarantee that closes the race window.
//
// 日本語
// POSIX の `rename(src, dest)` は既存の通常ファイルを上書きするので、存在確認と公開の間に外部
// プロセスが割り込むと、公開契約である `mode: 'create'` を黙って破ってしまう。`link()` は移植性のある
// 上書きしない公開手段で、`dest` が既に存在すれば POSIX ファイルシステムでも NTFS でもアトミックに
// `EEXIST` を返す。先行する `assertCreateTargetAbsent` は、競合のない経路でより分かりやすい
// `symlink_escape` / `file_already_exists` エラーを出すために残してあり、こちらが競合の窓を閉じる
// 確実な保証になる。
async function publishCreateNoClobber(
  tmpPath: string,
  target: string,
): Promise<void> {
  try {
    await fsp.link(tmpPath, target);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EEXIST') {
      throw new FsError(
        'file_already_exists',
        `file already exists: ${target}`,
      );
    }
    throw err;
  }
  // After link(), tmp and target name the same inode. Drop the
  // tmp name best-effort — if unlink fails the publish has still
  // succeeded, so we must not bubble the error and confuse the
  // caller into thinking the create failed.
  // 日本語: link() の後、tmp と target は同じ inode を指す。tmp の名前はベストエフォートで削除する —
  // unlink が失敗しても公開自体は成功しているので、エラーを伝播させて作成に失敗したと呼び出し側を混乱させてはならない。
  await fsp.unlink(tmpPath).catch(() => undefined);
}

// 【補足】rename を指数バックオフ（exponential backoff）で再試行する。再試行対象は EPERM/EACCES のみ。
// 【推測】主に Windows で、ウイルス対策ソフトやインデクサーが一時的にファイルを掴んでいるときに発生するため。
// 例: retries=3, delayMs=50 なら 50ms → 100ms → 200ms 待って計 4 回試行。
async function renameWithRetryLocal(
  src: string,
  dest: string,
  retries: number,
  delayMs: number,
): Promise<void> {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      await fsp.rename(src, dest);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      const retryable = code === 'EPERM' || code === 'EACCES';
      if (!retryable || attempt === retries) throw err;
      await new Promise((resolve) =>
        setTimeout(resolve, delayMs * 2 ** attempt),
      );
    }
  }
}

// 【補足】重ならない出現回数を数える（editAtomic の一意性チェック用）。
function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let index = 0;
  while (true) {
    const found = haystack.indexOf(needle, index);
    if (found === -1) return count;
    count += 1;
    index = found + needle.length;
  }
}

/**
 * Truncate a UTF-8 buffer to at most `maxBytes` bytes WITHOUT
 * splitting a multi-byte codepoint. `Buffer.subarray(0, n).toString('utf-8')`
 * silently emits U+FFFD replacement chars when `n` falls in the
 * middle of a 2-4-byte sequence (CJK, emoji); a downstream consumer
 * parsing JSON / source code over the truncated content sees corrupted
 * trailing bytes. We back off `n` to the last valid codepoint
 * boundary so the truncated string is always a clean prefix of the
 * original.
 *
 * Algorithm:
 * 1. If the buffer fits, return as-is.
 * 2. Walk back from `maxBytes` while the previous byte is a UTF-8
 *    continuation byte (`0b10xxxxxx`).
 * 3. The byte at the new boundary is now either ASCII (`<0x80`) or
 *    a leading byte. If it's a leading byte, check whether the full
 *    multi-byte sequence fits within `maxBytes`. If not, drop the
 *    leading byte too — the sequence is incomplete.
 *
 * 日本語
 * UTF-8 のバッファを、マルチバイトのコードポイントを分断 *せずに* 最大 `maxBytes` バイトへ
 * 切り詰める。`Buffer.subarray(0, n).toString('utf-8')` は、`n` が 2〜4 バイトの並び（CJK、絵文字）の
 * 途中に来ると黙って U+FFFD 置換文字を出してしまい、切り詰めた内容を JSON やソースコードとして
 * 解析する下流の利用者は末尾の壊れたバイトを目にする。`n` を直前の有効なコードポイント境界まで
 * 戻すので、切り詰めた文字列は常に元の文字列のきれいな先頭部分になる。
 *
 * アルゴリズム:
 * 1. バッファが収まるならそのまま返す。
 * 2. `maxBytes` から、直前のバイトが UTF-8 の継続バイト（`0b10xxxxxx`）である間は後退する。
 * 3. 新しい境界のバイトは ASCII（`<0x80`）か先頭バイトのいずれか。先頭バイトなら、マルチバイトの
 *    並び全体が `maxBytes` に収まるかを確認し、収まらなければ先頭バイトも落とす — 並びが不完全だから。
 * 【補足】【注意: 実装との差異】手順 2・3 の記述は旧実装のもの。現在の実装は「`buf[end]`（切断位置の
 * バイト）が継続バイトである間 end を減らす」だけで、手順 3 の長さ確認は行わない（関数内コメントの
 * とおり、subarray(0, end) が先頭バイトを既に除外するため不要になった）。結果は同じ。
 */
function safeUtf8Truncate(buf: Buffer, maxBytes: number): Buffer {
  if (buf.length <= maxBytes) return buf;
  // Walk `end` back through any UTF-8 continuation bytes
  // (`0b10xxxxxx`) at the cut position. After the loop:
  //   - `end == 0`, OR
  //   - `buf[end]` is a leading byte (top bits `0xxxxxxx`,
  //     `110xxxxx`, `1110xxxx`, or `11110xxx`).
  // Either way, `subarray(0, end)` is exactly the longest
  // codepoint-aligned prefix at most `maxBytes` long: if
  // `buf[end]` is the leading byte of an incomplete sequence
  // we exclude it; if `buf[end]` is ASCII (i.e. the original
  // `maxBytes` happened to land on a codepoint boundary) the
  // walk-back is a no-op and we still cut at `maxBytes`.
  // The earlier "seqLen check" was dead code — `subarray(0,
  // end)` already excludes the leading byte at index `end`,
  // so no further adjustment is ever needed.
  //
  // 日本語
  // 切断位置にある UTF-8 の継続バイト（`0b10xxxxxx`）を辿って `end` を後退させる。ループの後は:
  //   - `end == 0`、または
  //   - `buf[end]` が先頭バイト（上位ビットが `0xxxxxxx`, `110xxxxx`, `1110xxxx`, `11110xxx`）。
  // いずれにせよ `subarray(0, end)` は、長さ `maxBytes` 以下でコードポイント境界に揃った最長の
  // 先頭部分そのもの: `buf[end]` が不完全な並びの先頭バイトならそれを除外し、`buf[end]` が ASCII
  // （つまり元の `maxBytes` がたまたまコードポイント境界に当たった）なら後退は何もせず `maxBytes` で切る。
  // 以前の「seqLen チェック」は死んだコードだった — `subarray(0, end)` はインデックス `end` の
  // 先頭バイトを既に除外しているので、それ以上の調整はまったく必要ない。
  // 【補足】例: 「あ」（E3 81 82）の途中 maxBytes=2 で切る場合、buf[2]=0x82 は継続バイト → end=1、
  // buf[1]=0x81 も継続 → end=0 でループ終了。結果は空バッファ（「あ」全体が 2 バイトに収まらないため丸ごと落ちる）。
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end);
}

/**
 * Post-read pathname guard for handle-bound byte reads. The content read is
 * already tied to the opened inode; re-`lstat` confirms the requested path
 * still names that inode and was not replaced by a symlink before the response
 * is emitted. A swap after this final check remains outside the module's
 * point-in-time guarantee, but cannot change the bytes already read from the
 * original handle.
 *
 * 日本語
 * ハンドルに結び付いたバイト読み取りのための、読み取り後のパス名ガード。読んだ内容は既に open した
 * inode に結び付いている。再度の `lstat` で、応答を返す前に要求されたパスが今もその inode を指し、
 * シンボリックリンクに差し替えられていないことを確認する。この最終チェックより後の差し替えは
 * このモジュールの「ある時点での保証」の範囲外だが、元のハンドルから既に読んだバイトを変えることはできない。
 */
async function assertInodeStableAfterRead(
  p: string,
  preIno: bigint | number,
): Promise<void> {
  const post = await fsp.lstat(p);
  if (post.isSymbolicLink()) {
    throw new FsError(
      'symlink_escape',
      `path was replaced with a symlink during read: ${p}`,
      { hint: 'TOCTOU swap detected via post-read lstat' },
    );
  }
  const preNum = toBigInt(preIno);
  const postNum = toBigInt(post.ino);
  if (preNum !== 0n && postNum !== 0n && preNum !== postNum) {
    throw new FsError(
      'symlink_escape',
      `path inode changed during read: ${p}`,
      { hint: 'TOCTOU swap detected via inode comparison' },
    );
  }
}

/**
 * Pre-write TOCTOU guard. Mirrors the post-read inode check but
 * runs BEFORE the actual write. The earlier `resolve()` →
 * `writeTextFile()` window let an attacker swap `p` with a
 * symlink to outside the workspace; `atomicWriteFile`'s
 * underlying `resolveSymlinkChain` follows the symlink and the
 * write lands outside.
 *
 * Catches:
 * - the path is now a symlink (`isSymbolicLink()`) — reject
 *   with `symlink_escape` regardless of where it points; callers
 *   should re-`resolve` after a swap rather than blindly writing
 *   through the rename.
 *
 * Does NOT catch:
 * - swap-back AFTER this guard but BEFORE `lowFs.writeTextFile`
 *   completes — the residual race window. The proper fix is
 *   fd-based atomic write (`fsp.open(O_NOFOLLOW)` + temp + rename
 *   tied to the parent dir). This guard is the defense-in-depth
 *   layer that closes the wide window.
 *
 * Used by `writeText` and `edit()` immediately before
 * `lowFs.writeTextFile`. ENOENT is fine (ahead-of-create flow);
 * only an actual symlink is rejected.
 *
 * 日本語
 * 書き込み前の TOCTOU ガード。読み取り後の inode チェックと対になるもので、実際の書き込みの *前* に
 * 走る。以前は `resolve()` → `writeTextFile()` の間に、攻撃者が `p` をワークスペース外を指す
 * シンボリックリンクに差し替えられた。`atomicWriteFile` の下層の `resolveSymlinkChain` はリンクを
 * 辿るので、書き込みがワークスペース外に着地してしまう。
 *
 * 検出するもの:
 * - パスが今シンボリックリンクである（`isSymbolicLink()`）— リンク先に関係なく `symlink_escape` で
 *   拒否する。呼び出し側は差し替え後に盲目的に書き込むのではなく、再度 `resolve` すべき。
 *
 * 検出しないもの:
 * - このガードの *後*、`lowFs.writeTextFile` が完了する *前* の差し戻し — 残る競合の窓。
 *   正しい修正は fd ベースのアトミック書き込み（`fsp.open(O_NOFOLLOW)` + tmp + 親ディレクトリに
 *   結び付いた rename）。このガードは広い窓を閉じる多層防御の層である。
 *
 * `writeText` と `edit()` が `lowFs.writeTextFile` の直前に使う。ENOENT は問題ない（作成前の
 * フロー）。実際のシンボリックリンクだけを拒否する。
 * 【補足】【注意: 実装との差異】現在このガードを呼ぶのは writeText() のみ。edit() は
 * atomicWriteTextResolvedFile（tmp+rename、事前条件で lstat 検査あり）を使っており、
 * lowFs.writeTextFile もこのガードも呼ばない。
 */
async function assertNotSymlinkBeforeWrite(p: string): Promise<void> {
  let pre: Awaited<ReturnType<typeof fsp.lstat>>;
  try {
    pre = await fsp.lstat(p);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return; // ahead-of-create flow （作成前のフロー）
    throw err;
  }
  if (pre.isSymbolicLink()) {
    throw new FsError(
      'symlink_escape',
      `path was replaced with a symlink before write: ${p}`,
      {
        hint: 'TOCTOU swap detected via pre-write lstat — re-resolve before retrying',
      },
    );
  }
}

/**
 * Map a `Stats` or `Dirent` (both expose the same `isFile` /
 * `isDirectory` / `isSymbolicLink` methods) to the boundary's
 * narrow `kind` union. `FsStat['kind']` and `FsEntry['kind']` are
 * the same 4-value union, so a single helper keeps the
 * classification rule in one place.
 *
 * 日本語
 * `Stats` または `Dirent`（どちらも同じ `isFile` / `isDirectory` / `isSymbolicLink` メソッドを持つ）を、
 * 境界の狭い `kind` ユニオンに対応付ける。`FsStat['kind']` と `FsEntry['kind']` は同じ 4 値の
 * ユニオンなので、1 つのヘルパーで分類規則を 1 か所にまとめておく。
 * 【補足】引数型はメソッドだけを持つ構造的な型（structural typing）。Java のように共通インターフェースを
 * implements していなくても、同じ形を持つオブジェクトなら渡せる。
 */
function kindFromStatLike(s: {
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}): FsStat['kind'] {
  if (s.isSymbolicLink()) return 'symlink';
  if (s.isDirectory()) return 'directory';
  if (s.isFile()) return 'file';
  return 'other';
}

function errorCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException)?.code;
}

// 【補足】glob のルート失敗などで、errno を監査用の FsErrorKind に対応付ける。
// ENOENT/ELOOP は symlink_escape に分類している（【推測】リンク切れ・循環リンクとみなすため）。
function errorKindForRealpathFailure(err: unknown): FsErrorKind {
  const code = errorCode(err);
  if (code === 'EACCES' || code === 'EPERM') return 'permission_denied';
  if (code === 'ENOENT' || code === 'ELOOP') return 'symlink_escape';
  return 'io_error';
}

// 【補足】core の書き込み API（writeTextFile / encodeTextFileContentAsync）に渡す `_meta` オブジェクトを作る。
// 指定されたキーだけを詰め、何もなければ undefined を返す。
function buildWriteMeta(
  opts: WriteTextFileOptions & { lineEnding?: 'crlf' | 'lf' },
): Record<string, unknown> | undefined {
  const meta: Record<string, unknown> = {};
  if (opts.bom !== undefined) meta['bom'] = opts.bom;
  if (opts.encoding) meta['encoding'] = opts.encoding;
  if (opts.lineEnding) meta['lineEnding'] = opts.lineEnding;
  return Object.keys(meta).length > 0 ? meta : undefined;
}

// Re-export so routes can access the orchestrator surface from a
// single `serve/fs/index.js` import.
// 日本語: ルートが単一の `serve/fs/index.js` の import からオーケストレーターの機能にアクセスできるよう再エクスポートする。
export { MAX_READ_BYTES };
