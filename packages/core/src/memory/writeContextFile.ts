/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: コンテキストファイル（既定は QWEN.md。setMemoryFilename() で
// AGENTS.md 等に変更可能）を、ワークスペース直下またはグローバル（~/.qwen/）に
// 追記（append）または全置換（replace）で書き込むヘルパー。
// 同じファイルへの同時書き込みで内容が失われないよう、ファイルごとのミューテックス（Mutex）で排他し、
// ロック取得にはタイムアウトを設ける。
// 主な呼び出し元: packages/cli/src/serve/workspace-memory.ts（qwen serve デーモンの
// POST /workspace/memory ルート）、packages/cli/src/serve/acp-http/dispatch.ts。
// 【補足】このファイル名は camelCase（既存ファイルの例外として許容されているもの）。
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import {
  E_TIMEOUT,
  Mutex,
  withTimeout,
  type MutexInterface,
} from 'async-mutex';
import { Storage } from '../config/storage.js';
import {
  getCurrentMemoryFilename,
  MEMORY_SECTION_HEADER,
} from '../utils/memory-constants.js';

/**
 * Per-resolved-file mutex map. Two simultaneous `writeWorkspaceContextFile`
 * calls targeting the same file would otherwise race read-then-write:
 * both reads see the same existing content, both compose new content in
 * memory, and the later `fs.writeFile` overwrites the earlier append.
 * Result is a silently-lost entry with both callers observing success.
 *
 * Pattern mirrors `packages/core/src/utils/jsonl-utils.ts:36-46`. The
 * Map grows by one entry per unique resolved path; production has at
 * most two (workspace QWEN.md + global QWEN.md), so no cleanup is
 * required. Tests use tmpdirs and clean up with `afterEach` — the Map
 * keeps inert entries between tests but each entry is a single Mutex
 * that acquires no resources when idle.
 *
 * 日本語
 * 解決済みファイルパスごとのミューテックスの Map。同じファイルを対象とする
 * `writeWorkspaceContextFile` の呼び出しが 2 つ同時に走ると、「読んでから書く」処理が
 * 競合する。両方が同じ既存内容を読み、両方がメモリ上で新しい内容を組み立て、後から実行された
 * `fs.writeFile` が先の追記を上書きしてしまう。結果として、両方の呼び出し元が成功を観測したまま
 * エントリが黙って失われる。
 *
 * このパターンは `packages/core/src/utils/jsonl-utils.ts:36-46` と同じ。Map は一意な解決済み
 * パスごとに 1 エントリずつ増えるが、本番環境では最大 2 つ（ワークスペースの QWEN.md と
 * グローバルの QWEN.md）なので後始末は不要。テストは一時ディレクトリを使い `afterEach` で
 * 片付ける。Map にはテスト間で使われないエントリが残るが、各エントリは待機中に何のリソースも
 * 確保しない Mutex 1 つにすぎない。
 * 【補足】Node.js はシングルスレッドだが、await で処理が中断・再開されるため、
 * 非同期処理どうしの「読む→書く」の間に別の処理が割り込みうる。その対策としての Mutex。
 */
const fileLocks = new Map<string, MutexInterface>();

/**
 * Per-file-mutex acquire deadline. A wedged filesystem (NFS hiccup,
 * disk I/O stall, locked OneDrive sync target) would otherwise let
 * `runExclusive` hold indefinitely — every subsequent `POST
 * /workspace/memory` for the same path queues up with no deadline,
 * no abort path, and no diagnostic. 30 s is generous for any sane
 * filesystem op while bounded enough that a single stalled write
 * doesn't silently consume the daemon's request budget.
 *
 * On timeout `withTimeout` rejects with the sentinel `E_TIMEOUT`,
 * which `writeWorkspaceContextFile` catches and rethrows as the
 * typed `WorkspaceMemoryWriteTimeoutError` for the route to map to
 * a 500 `memory_write_timeout`.
 *
 * 日本語
 * ファイルごとのミューテックス取得の期限。ファイルシステムが固まった場合（NFS の一時的な不調、
 * ディスク I/O の停止、ロックされた OneDrive 同期先など）、これが無いと `runExclusive` が
 * 無期限に保持され、同じパスへの後続の `POST /workspace/memory` はすべて期限も中断手段も
 * 診断情報もないまま待ち行列に積まれる。30 秒は正常なファイルシステム操作には十分な長さであり、
 * 1 つの書き込みが止まってもデーモンのリクエスト処理能力を黙って食いつぶさない程度に制限されている。
 *
 * タイムアウト時、`withTimeout` は番兵値（sentinel）`E_TIMEOUT` で reject する。
 * `writeWorkspaceContextFile` はそれを捕まえて型付きの `WorkspaceMemoryWriteTimeoutError` として
 * 投げ直し、ルート側はそれを 500 `memory_write_timeout` に対応付ける。
 */
const FILE_LOCK_TIMEOUT_MS = 30_000;

// 【補足】パスに対応する Mutex を取得する（無ければタイムアウト付きで作成して登録する）。
function getFileLock(filePath: string): MutexInterface {
  let lock = fileLocks.get(filePath);
  if (!lock) {
    lock = withTimeout(new Mutex(), FILE_LOCK_TIMEOUT_MS);
    fileLocks.set(filePath, lock);
  }
  return lock;
}

/**
 * Thrown when the per-file mutex acquire times out. The route maps
 * this to a 500 with `code: 'memory_write_timeout'` so SDK callers
 * can branch on a stalled-fs / hung-write condition without parsing
 * a generic 500.
 *
 * 日本語
 * ファイルごとのミューテックス取得がタイムアウトしたときに投げられる。ルートはこれを
 * `code: 'memory_write_timeout'` 付きの 500 に対応付けるので、SDK の呼び出し元は汎用の 500 を
 * 解析しなくても「ファイルシステムの停止／書き込みのハング」状態で分岐できる。
 */
export class WorkspaceMemoryWriteTimeoutError extends Error {
  readonly filePath: string;
  readonly timeoutMs: number;
  constructor(filePath: string, timeoutMs: number) {
    super(
      `Workspace memory write at ${filePath} did not acquire the per-file ` +
        `lock within ${timeoutMs}ms — another write may be stalled (NFS / ` +
        `OneDrive / locked file). Retry or restart the daemon.`,
    );
    this.name = 'WorkspaceMemoryWriteTimeoutError';
    this.filePath = filePath;
    this.timeoutMs = timeoutMs;
  }
}

// 【補足】書き込み先: workspace = プロジェクトルート直下、global = ~/.qwen/ 直下。
// 書き込み方法: append = "## Qwen Added Memories" セクションへ追記、replace = ファイル全体を置換。
export type WriteContextFileScope = 'workspace' | 'global';
export type WriteContextFileMode = 'append' | 'replace';

export interface WriteContextFileOptions {
  scope: WriteContextFileScope;
  mode: WriteContextFileMode;
  /**
   * Content to write. For `append`, this is added under the
   * `MEMORY_SECTION_HEADER` block. For `replace`, this becomes the
   * file's full contents.
   *
   * 日本語
   * 書き込む内容。`append` の場合は `MEMORY_SECTION_HEADER` のブロック内に追加される。
   * `replace` の場合はこれがファイルの内容全体になる。
   */
  content: string;
  /**
   * Absolute path to the workspace root (used when `scope === 'workspace'`).
   * Ignored for `global` writes.
   *
   * 日本語
   * ワークスペースのルートの絶対パス（`scope === 'workspace'` のときに使用）。
   * `global` の書き込みでは無視される。
   */
  projectRoot: string;
  /** Rejects a stale caller immediately before a filesystem mutation. （ファイルシステムを変更する直前に、古くなった呼び出し元を拒否する。【補足】例外を投げることで書き込みを中止させるコールバック） */
  assertCanCommit?: () => void;
}

export interface WriteContextFileResult {
  filePath: string;
  /**
   * Bytes actually written by this call. `0` on the no-op short-
   * circuit path (`changed: false`). NOT a measurement of the file's
   * on-disk size — callers that need that should `fs.stat` the
   * returned `filePath` directly.
   *
   * 日本語
   * この呼び出しで実際に書き込んだバイト数。何もしない短絡経路（`changed: false`）では `0`。
   * ファイルのディスク上のサイズを測ったものではない。それが必要な呼び出し元は、返された
   * `filePath` を直接 `fs.stat` すること。
   */
  bytesWritten: number;
  /**
   * `true` when the call actually mutated the file on disk; `false`
   * when the helper short-circuited because the requested write would
   * have been a no-op (e.g. `mode: 'append'` with whitespace-only
   * content). Callers like the `qwen serve` POST route use this to
   * suppress spurious `memory_changed` events that would otherwise
   * fan out for a write that didn't change anything.
   *
   * 日本語
   * 呼び出しが実際にディスク上のファイルを変更した場合は `true`。要求された書き込みが何もしない
   * 結果になる（例: 空白だけの内容での `mode: 'append'`）ためヘルパーが短絡した場合は `false`。
   * `qwen serve` の POST ルートなどの呼び出し元はこれを使い、何も変えなかった書き込みで
   * 不要な `memory_changed` イベントが配信されるのを抑止する。
   */
  changed: boolean;
}

/**
 * Append/replace `QWEN.md` for the workspace or the user's global
 * `~/.qwen/` directory. Used by the `qwen serve` daemon's
 * `POST /workspace/memory` route (issue #4175 PR 16) and any other
 * caller that needs to mutate hierarchical memory through code.
 *
 * Append mode preserves any prose already in the file: when a
 * `## Qwen Added Memories` section exists, the new content is
 * appended to the end of the file; when it doesn't, a fresh section
 * header is added before the content. This matches the shape the
 * agent-side `save_memory` tool produces, so files written through
 * the daemon route round-trip cleanly with the existing CLI surface.
 *
 * Replace mode overwrites the whole file with `content` verbatim.
 * Callers should canonicalize/validate `content` before passing.
 *
 * Path safety: `projectRoot` MUST be absolute. Callers are expected
 * to pass a daemon-canonicalized workspace path (the bridge's
 * `boundWorkspace`); this helper does not re-canonicalize.
 *
 * 日本語
 * ワークスペースまたはユーザーのグローバル `~/.qwen/` ディレクトリの `QWEN.md` に追記／置換する。
 * `qwen serve` デーモンの `POST /workspace/memory` ルート（issue #4175 PR 16）や、
 * 階層型メモリ（hierarchical memory）をコードから変更する必要があるその他の呼び出し元が使う。
 *
 * 追記モードはファイル内の既存の文章を保持する。`## Qwen Added Memories` セクションが
 * あれば新しい内容をファイル末尾に追加し、無ければ新しいセクション見出しを内容の前に追加する。
 * これはエージェント側の `save_memory` ツールが作る形と同じなので、デーモンのルート経由で
 * 書いたファイルも既存の CLI 機能と問題なく相互に読み書きできる。
 *
 * 置換モードはファイル全体を `content` そのままで上書きする。呼び出し元は渡す前に
 * `content` を正規化・検証しておくこと。
 *
 * パスの安全性: `projectRoot` は絶対パスでなければならない（MUST）。呼び出し元はデーモンで
 * 正規化済みのワークスペースパス（ブリッジの `boundWorkspace`）を渡す想定で、このヘルパーは
 * 再正規化しない。
 *
 * 【注意: 実装との差異】「既存セクションがあればファイル末尾に追加」とあるが、実装
 * （composeAppendedContent）はセクションの後に別の `## ` 見出しがある場合、その見出しの直前
 * （セクション内）に挿入する。末尾に追加するのは、セクションが最後のブロックの場合のみ。
 */
export async function writeWorkspaceContextFile(
  options: WriteContextFileOptions,
): Promise<WriteContextFileResult> {
  if (!path.isAbsolute(options.projectRoot)) {
    throw new Error(
      `writeWorkspaceContextFile: projectRoot must be absolute, got "${options.projectRoot}"`,
    );
  }
  const filePath = resolveContextFilePath(options.scope, options.projectRoot);

  // Hold the per-file mutex for the entire read-compose-write sequence
  // INCLUDING the whitespace-only no-op detection. Two concurrent
  // POSTs targeting the same file (one whitespace-only, one with real
  // content) would otherwise let the no-op `fs.stat` see a stale size
  // — the no-op's `changed: false` would still be correct but
  // `bytesWritten` could lag the post-write reality. Holding the
  // mutex makes the snapshot consistent. `replace` mode also acquires
  // the lock so a concurrent `replace` + `append` against the same
  // file produces a deterministic last-write rather than a partial
  // composite.
  //
  // 日本語
  // 空白だけの内容による no-op 判定も含め、「読む→組み立てる→書く」の一連の処理全体で
  // ファイルごとのミューテックスを保持する。同じファイルへ同時に 2 つの POST（片方は空白だけ、
  // もう片方は実際の内容）が来ると、そうしないと no-op 側の `fs.stat` が古いサイズを見てしまう。
  // no-op の `changed: false` は正しいままでも、`bytesWritten` が書き込み後の実態より遅れうる。
  // ミューテックスを保持すればスナップショットが一貫する。`replace` モードもロックを取るので、
  // 同じファイルへの `replace` と `append` が同時に来ても、中途半端に混ざった結果ではなく
  // 決定的な「最後の書き込み」になる。
  // 【補足】runExclusive はロックを取得してからコールバックを実行し、終了時（例外時も）に解放する。
  try {
    return await getFileLock(filePath).runExclusive(
      async () => await runWrite(filePath, options),
    );
  } catch (err) {
    // `withTimeout` rejects with the `E_TIMEOUT` sentinel when the
    // mutex acquire deadline elapses — typically a wedged write on
    // a stalled FS (NFS hiccup, locked OneDrive sync, kernel I/O
    // hang). Translate to a typed error so the route can map to a
    // structured 500 instead of a generic catch-all.
    //
    // 日本語
    // ミューテックス取得の期限が切れると、`withTimeout` は番兵値 `E_TIMEOUT` で reject する。
    // 典型的には、停止したファイルシステム上で書き込みが固まった場合（NFS の一時的不調、
    // ロックされた OneDrive 同期、カーネル I/O のハング）。ルートが汎用の例外処理ではなく
    // 構造化された 500 に対応付けられるよう、型付きのエラーに変換する。
    if (err === E_TIMEOUT) {
      throw new WorkspaceMemoryWriteTimeoutError(
        filePath,
        FILE_LOCK_TIMEOUT_MS,
      );
    }
    throw err;
  }
}

// 【補足】ロック取得後に実行される書き込み本体。assertCanCommit をファイル変更の直前ごとに
// 呼び、呼び出し元の状態が古くなっていれば書き込み前に中止させる。
async function runWrite(
  filePath: string,
  options: WriteContextFileOptions,
): Promise<WriteContextFileResult> {
  if (options.mode === 'append' && isWhitespaceOnly(options.content)) {
    // No-op short-circuit. Skip the mkdir + writeFile path entirely
    // so the parent dir mtime isn't bumped on a request that
    // changed nothing — the whitespace-only `\n\n` case from a
    // flaky pipeline must not reach the filesystem at all.
    //
    // `bytesWritten` is `0` (zero bytes were actually written),
    // not the existing file's `stat.size`. Earlier revisions returned
    // `stat.size` here so the response carried "current file size",
    // but that conflated two semantics under one field: clients
    // accumulating writes via `sum(bytesWritten)` got the file size
    // added in for every whitespace POST. `changed: false` already
    // gives clients the no-op signal; the byte count should remain
    // true to its field name.
    //
    // 日本語
    // 何もしない短絡処理。mkdir と writeFile の経路を丸ごと飛ばし、何も変えないリクエストで
    // 親ディレクトリの mtime が更新されないようにする。不安定なパイプラインから来る空白だけの
    // `\n\n` のようなケースは、ファイルシステムに一切到達してはならない。
    //
    // `bytesWritten` は `0`（実際に書き込んだのは 0 バイト）であり、既存ファイルの `stat.size`
    // ではない。以前の版はここで `stat.size` を返し、レスポンスに「現在のファイルサイズ」を
    // 載せていたが、1 つのフィールドに 2 つの意味を混在させていた。書き込み量を
    // `sum(bytesWritten)` で累計するクライアントは、空白だけの POST のたびにファイルサイズが
    // 加算されてしまっていた。no-op の合図は `changed: false` がすでに伝えているので、
    // バイト数はフィールド名どおりの意味を保つべきである。
    return { filePath, bytesWritten: 0, changed: false };
  }

  options.assertCanCommit?.();
  await fs.mkdir(path.dirname(filePath), { recursive: true });

  if (options.mode === 'replace') {
    options.assertCanCommit?.();
    await fs.writeFile(filePath, options.content, {
      encoding: 'utf8',
      mode: 0o644,
    });
    return {
      filePath,
      bytesWritten: Buffer.byteLength(options.content, 'utf8'),
      changed: true,
    };
  }

  const next = await composeAppendedContent(filePath, options.content);
  options.assertCanCommit?.();
  await fs.writeFile(filePath, next, { encoding: 'utf8', mode: 0o644 });
  return {
    filePath,
    bytesWritten: Buffer.byteLength(next, 'utf8'),
    changed: true,
  };
}

function resolveContextFilePath(
  scope: WriteContextFileScope,
  projectRoot: string,
): string {
  // Honor `setMemoryFilename()` overrides so POST writes to the same
  // file GET surfaces. With the prior `DEFAULT_CONTEXT_FILENAME` hard-
  // code, a deployment that switched the context filename to
  // `AGENTS.md` would have GET listing the new file while POST kept
  // appending to a stale `QWEN.md` — clients then observed "I just
  // wrote content but it's missing from /workspace/memory". Mirrors the
  // discovery path's `getAllMemoryFilenames()` usage in
  // `workspace-memory.ts:collectWorkspaceMemoryStatus`.
  //
  // 日本語
  // POST が GET で見えるファイルと同じファイルへ書くよう、`setMemoryFilename()` による上書き設定に
  // 従う。以前のように `DEFAULT_CONTEXT_FILENAME` をハードコードしていると、コンテキストファイル名を
  // `AGENTS.md` に切り替えた環境では、GET は新しいファイルを列挙する一方で POST は古い `QWEN.md` に
  // 追記し続け、クライアントからは「書いたはずの内容が /workspace/memory に無い」ように見えていた。
  // 探索側の `workspace-memory.ts:collectWorkspaceMemoryStatus` での `getAllMemoryFilenames()` の
  // 使い方に合わせている。
  const filename = getCurrentMemoryFilename();
  if (scope === 'workspace') {
    return path.join(projectRoot, filename);
  }
  return path.join(Storage.getGlobalQwenDir(), filename);
}

/**
 * Cap on the existing-file size we'll read into memory before
 * appending. The POST route caps NEW content at 1 MB but a malicious
 * or accidental client could grow the file to arbitrary size over
 * time (workspace QWEN.md is operator-controlled but the global
 * `~/.qwen/QWEN.md` may have been edited externally). 16 MB sits
 * three orders of magnitude above any realistic user-authored
 * memory file while still bounding the daemon's transient memory
 * cost per append. Hitting this cap means QWEN.md has grown past
 * any reasonable size and the operator should clean it up — we
 * 500 the route with a structured error rather than try to
 * stream-process a corrupted file.
 *
 * 日本語
 * 追記前にメモリへ読み込む既存ファイルのサイズ上限。POST ルートは新しい内容を 1 MB に制限して
 * いるが、悪意のある、または不注意なクライアントが時間をかけてファイルを任意の大きさに
 * 育てることはありうる（ワークスペースの QWEN.md は運用者の管理下だが、グローバルの
 * `~/.qwen/QWEN.md` は外部で編集されている可能性がある）。16 MB は現実的なユーザー作成の
 * メモリファイルより 3 桁大きい一方で、追記 1 回あたりのデーモンの一時的なメモリ消費を抑えられる。
 * この上限に達したということは QWEN.md が常識的なサイズを超えて肥大化しているので、運用者が
 * 整理すべきである。壊れたファイルをストリーム処理しようとするのではなく、構造化エラーで
 * ルートを 500 にする。
 */
const MAX_EXISTING_FILE_BYTES = 16 * 1024 * 1024;

// 【補足】既存ファイルが MAX_EXISTING_FILE_BYTES を超えて追記できないときのエラー。
// packages/cli/src/serve/workspace-memory.ts で `memory_file_too_large` コードに対応付けられる。
export class WorkspaceMemoryFileTooLargeError extends Error {
  readonly filePath: string;
  readonly bytes: number;
  readonly limit: number;
  constructor(filePath: string, bytes: number, limit: number) {
    super(
      `Existing memory file at ${filePath} is ${bytes} bytes, exceeds ` +
        `the ${limit}-byte cap for safe append. Trim the file or use ` +
        `mode=replace to overwrite it.`,
    );
    this.name = 'WorkspaceMemoryFileTooLargeError';
    this.filePath = filePath;
    this.bytes = bytes;
    this.limit = limit;
  }
}

// 【補足】追記後のファイル内容全体を組み立てる（書き込みは呼び出し元が行う）。
// 1. 既存ファイルを読む（無ければ空文字列、サイズ超過なら例外）。
// 2. 新しい内容の前後の改行を除く。空になれば既存内容をそのまま返す。
// 3. 既存が空なら「見出し + 内容」。
// 4. 見出しが無ければ、既存内容の末尾に空行を挟んで「見出し + 内容」を追加。
// 5. 見出しがあれば、その後ろの次の `## ` 見出しの直前に挿入（無ければファイル末尾に追加）。
async function composeAppendedContent(
  filePath: string,
  newContent: string,
): Promise<string> {
  let existing = '';
  try {
    // `stat` first so we can refuse pathological files BEFORE pulling
    // them into memory. Without this check a 200 MB QWEN.md would
    // load fully into the daemon's heap on every append, even though
    // the route's 1 MB new-content cap caught the request body.
    //
    // 日本語
    // 先に `stat` して、異常なファイルをメモリへ読み込む「前に」拒否できるようにする。
    // このチェックが無いと、ルートの 1 MB の新規内容上限でリクエスト本体を抑えていても、
    // 200 MB の QWEN.md が追記のたびにデーモンのヒープへ丸ごと読み込まれてしまう。
    const stat = await fs.stat(filePath);
    if (stat.size > MAX_EXISTING_FILE_BYTES) {
      throw new WorkspaceMemoryFileTooLargeError(
        filePath,
        stat.size,
        MAX_EXISTING_FILE_BYTES,
      );
    }
    existing = await fs.readFile(filePath, 'utf8');
  } catch (err) {
    if (err instanceof WorkspaceMemoryFileTooLargeError) throw err;
    if (!isEnoent(err)) throw err;
  }

  const trimmed = trimNewlines(newContent);
  if (trimmed.length === 0) return existing;

  if (existing.length === 0) {
    return `${MEMORY_SECTION_HEADER}\n${trimmed}\n`;
  }

  const sectionIdx = existing.indexOf(MEMORY_SECTION_HEADER);
  if (sectionIdx === -1) {
    const sep = existing.endsWith('\n') ? '' : '\n';
    return `${existing}${sep}\n${MEMORY_SECTION_HEADER}\n${trimmed}\n`;
  }

  // Section header found. Append the new entry INSIDE the section, not
  // necessarily at the end of the file. Without this guard, a file
  // whose `## Qwen Added Memories` block is followed by another
  // `## ...` heading would land each new entry past the next heading
  // — silently moving entries into the wrong section.
  //
  // The naive `indexOf('\n## ')` scan, however, can match `## ` lines
  // INSIDE fenced code blocks (` ``` `) — common in user-authored
  // QWEN.md memory entries that quote API documentation containing
  // markdown headings. Track fence state while scanning and only
  // accept matches outside fences. If no real heading is found
  // (memory section is the last block), keep the previous behavior
  // of appending to EOF.
  //
  // 日本語
  // セクション見出しが見つかった。新しいエントリはファイル末尾とは限らず、セクションの「中」に
  // 追加する。このガードが無いと、`## Qwen Added Memories` ブロックの後に別の `## ...` 見出しが
  // 続くファイルでは、新しいエントリが次の見出しの後ろに入り、黙って別のセクションへ
  // 移ってしまう。
  //
  // ただし単純な `indexOf('\n## ')` の走査だと、フェンス付きコードブロック（` ``` `）の中にある
  // `## ` 行にも一致してしまう。これは、Markdown 見出しを含む API ドキュメントを引用した
  // ユーザー作成の QWEN.md メモリエントリではよくあること。走査中にフェンスの状態を追跡し、
  // フェンスの外での一致だけを採用する。本当の見出しが見つからなければ（メモリセクションが
  // 最後のブロック）、従来どおりファイル末尾に追記する。
  const afterHeaderIdx = sectionIdx + MEMORY_SECTION_HEADER.length;
  const nextHeaderRel = findNextTopLevelHeading(existing, afterHeaderIdx);
  if (nextHeaderRel === -1) {
    const sep = existing.endsWith('\n') ? '' : '\n';
    return `${existing}${sep}${trimmed}\n`;
  }
  const insertAt = afterHeaderIdx + nextHeaderRel;
  const before = existing.slice(0, insertAt);
  const after = existing.slice(insertAt);
  const sep = before.endsWith('\n') ? '' : '\n';
  return `${before}${sep}${trimmed}\n${after}`;
}

/**
 * Find the byte offset of the next `\n## ` heading in `text` starting
 * at position `start`, skipping any matches that fall inside a fenced
 * code block (lines opening with ``` ``` `` `). Returns the offset
 * RELATIVE TO `start` (so callers can do `start + result`), or `-1`
 * when no real heading is found.
 *
 * The fence detector is line-based: a line whose first three
 * characters are ``` ``` `` ` toggles fence state. Doesn't model
 * indented code blocks (4+ leading spaces) — `## ` inside an
 * indented code block is rare enough not to justify the parser
 * complexity, and a misclassification only causes us to fall back
 * to EOF-append, which is the legacy behavior.
 *
 * 日本語
 * `text` の位置 `start` 以降で、次の `\n## ` 見出しの位置を探す。フェンス付きコードブロック
 * （``` ``` `` ` で始まる行）の中の一致は飛ばす。戻り値は `start` からの「相対」オフセット
 * （呼び出し元は `start + result` とする）で、本当の見出しが無ければ `-1`。
 * 【補足】コメントでは byte offset とあるが、実際は JS 文字列のインデックス（UTF-16 単位）。
 *
 * フェンス検出は行単位。先頭 3 文字が ``` ``` `` ` の行でフェンス状態を反転する。インデントされた
 * コードブロック（先頭に 4 つ以上の空白）は扱わない。インデントされたコードブロック内の `## ` は
 * まれでパーサーを複雑にするほどではなく、誤判定してもファイル末尾への追記（従来の動作）に
 * フォールバックするだけだから。
 * 【補足】実装では ``` に加えて `~~~` もフェンスとして扱う（関数内コメント参照）。
 */
function findNextTopLevelHeading(text: string, start: number): number {
  let inFence = false;
  let lineStart = start;
  for (let i = start; i < text.length; i++) {
    if (text.charCodeAt(i) !== 0x0a /* \n */) continue;
    const nextLineStart = i + 1;
    // Toggle fence state if the JUST-FINISHED line opens/closes a
    // fence. Strict prefix check — leading whitespace is intentional
    // because a 4-space-indented "```" is markdown code-block content,
    // not a fence marker. CommonMark allows both ` ``` ` and `~~~` as
    // fence delimiters; both must toggle the inside-fence state so a
    // `## heading` inside a `~~~` block isn't treated as a section
    // boundary.
    //
    // 日本語
    // 「直前に読み終えた行」がフェンスを開く／閉じる行なら、フェンス状態を反転する。前方一致を
    // 厳密に判定しており、先頭の空白を許さないのは意図的。4 つの空白でインデントされた "```" は
    // Markdown ではコードブロックの内容であってフェンス記号ではないため。CommonMark は
    // ` ``` ` と `~~~` の両方をフェンス区切りとして認めているので、`~~~` ブロック内の
    // `## heading` がセクション境界とみなされないよう、どちらでもフェンス内状態を反転させる。
    if (
      text.startsWith('```', lineStart) ||
      text.startsWith('~~~', lineStart)
    ) {
      inFence = !inFence;
    }
    // Heading match runs against the boundary `\n## ` (the four chars
    // starting at the newline we just observed). Skip when in fence.
    //
    // 日本語
    // 見出しの一致判定は境界 `\n## `（今見つけた改行から始まる 4 文字）に対して行う。
    // フェンス内なら飛ばす。
    if (!inFence && text.startsWith('## ', nextLineStart)) {
      return i - start; // relative offset of the `\n` separator （区切りの `\n` の相対オフセット）
    }
    lineStart = nextLineStart;
  }
  return -1;
}

// 【補足】エラーが ENOENT（ファイルが存在しない）かを判定する。unknown 型を安全に絞り込むため
// typeof / null チェックを経てからプロパティにアクセスしている。
function isEnoent(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: string }).code === 'ENOENT'
  );
}

/**
 * Hand-rolled `^\s+|\s+$` substitute. CodeQL's polynomial-regex
 * detector flags `\s+` with anchors as a ReDoS risk on
 * attacker-controlled input; the linear loop sidesteps the rule
 * without changing behavior. Mirrors the same pattern used by
 * `auth.ts:120-125` for header-credential parsing.
 *
 * 日本語
 * 手書きの `^\s+|\s+$` の代替。CodeQL の多項式正規表現検出器は、アンカー付きの `\s+` を
 * 攻撃者が制御する入力に対する ReDoS（正規表現によるサービス拒否）リスクとして検出する。
 * 線形のループにすれば、動作を変えずにこのルールを回避できる。ヘッダーの認証情報の解析で
 * `auth.ts:120-125` が使っているのと同じパターン。
 * 【補足】実際には「文字列が空白文字だけで構成されているか」を判定する関数。
 */
function isWhitespaceOnly(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    // ASCII space, tab, line feed, carriage return, form feed,
    // vertical tab. All non-printable whitespace control chars the
    // route's "no-op append" check should treat as empty content.
    // （日本語: ASCII の空白、タブ、改行（LF）、復帰（CR）、改ページ（FF）、垂直タブ。
    // ルートの「何もしない追記」判定が空の内容とみなすべき、印字されない空白制御文字すべて。）
    if (
      c !== 0x20 &&
      c !== 0x09 &&
      c !== 0x0a &&
      c !== 0x0d &&
      c !== 0x0c &&
      c !== 0x0b
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Hand-rolled `^\n+|\n+$` substitute. Same CodeQL rationale as
 * `isWhitespaceOnly`. Trims only `\n` so the section-header insert
 * path keeps its newline framing semantics — a leading `\t` in
 * `newContent` is preserved as part of the user's bullet, while
 * `\n\n- entry\n` collapses to `- entry`.
 *
 * 日本語
 * 手書きの `^\n+|\n+$` の代替。理由は `isWhitespaceOnly` と同じく CodeQL 対策。
 * セクション見出しへ挿入する処理の改行の扱いを保つため、`\n` だけを除去する。
 * `newContent` の先頭の `\t` はユーザーの箇条書きの一部として保持され、
 * `\n\n- entry\n` は `- entry` になる。
 */
function trimNewlines(s: string): string {
  let start = 0;
  let end = s.length;
  while (start < end && s.charCodeAt(start) === 0x0a) start++;
  while (end > start && s.charCodeAt(end - 1) === 0x0a) end--;
  return start === 0 && end === s.length ? s : s.slice(start, end);
}
