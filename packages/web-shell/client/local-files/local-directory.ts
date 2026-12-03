/**
 * Path-safe filesystem facade over one user-granted directory.
 *
 * Every path is relative to the granted root: the File System Access API gives
 * no way to reach outside it, and the checks here exist so a model-supplied
 * path cannot even *ask* for that (no absolute paths, no `..`, no backslashes).
 *
 * The handle types are structural rather than the DOM interfaces so this module
 * is testable with an in-memory tree; a real `FileSystemDirectoryHandle`
 * satisfies them as-is.
 *
 * 日本語
 * ユーザーが許可した 1 つのディレクトリに対する、パス安全なファイルシステムのファサード（facade）。
 *
 * すべてのパスは許可されたルートからの相対パス: File System Access API にはそもそも
 * ルートの外へ出る手段が無いが、ここでのチェックは、モデルが渡すパスがその外を
 * *要求すること自体*できないようにするためにある（絶対パス・`..`・バックスラッシュを禁止）。
 *
 * ハンドルの型は DOM のインターフェースではなく構造的な（structural）型にしてあるので、
 * このモジュールはメモリ上のツリーでテストできる。本物の `FileSystemDirectoryHandle` は
 * そのままでこれらの型を満たす。
 *
 * 【補足】このファイルの役割:
 * mcp-server.ts の LocalFilesMcpServer から呼ばれ、MCP ツール（list_directory / read_file /
 * write_file / search_files）の実処理を行う。AI モデルが指定する path は信頼できない入力として扱い、
 * 1. splitRelativePath() で検証・分解し、2. ハンドルを 1 段ずつたどって対象を得て、
 * 3. サイズ上限（LocalDirectoryLimits）や UTF-8 厳格デコードで安全性を確保する。
 * 失敗はすべて LocalDirectoryError（code 付き）に変換し、MCP サーバー側でツールエラーとして LLM に返される。
 */

// 【補足】以下 4 つは File System Access API の File / FileSystemWritableFileStream /
// FileSystemFileHandle / FileSystemDirectoryHandle のうち、このモジュールが使う部分だけを抜き出した型。
export interface LocalFileLike {
  readonly size: number;
  readonly lastModified: number;
  readonly type: string;
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface LocalFileWriterLike {
  write(data: string): Promise<void>;
  close(): Promise<void>;
}

export interface LocalFileHandleLike {
  readonly kind: 'file';
  readonly name: string;
  getFile(): Promise<LocalFileLike>;
  createWritable(): Promise<LocalFileWriterLike>;
}

export interface LocalDirectoryHandleLike {
  readonly kind: 'directory';
  readonly name: string;
  getDirectoryHandle(
    name: string,
    options?: { create?: boolean },
  ): Promise<LocalDirectoryHandleLike>;
  getFileHandle(
    name: string,
    options?: { create?: boolean },
  ): Promise<LocalFileHandleLike>;
  values(): AsyncIterableIterator<unknown>;
}

// 【補足】エラーの種類。LLM に返すメッセージとは別に、テストや呼び出し側が機械的に判別するためのコード。
export type LocalDirectoryErrorCode =
  | 'invalid_path'
  | 'not_found'
  | 'not_a_directory'
  | 'not_a_file'
  | 'too_large'
  | 'binary_content'
  | 'permission_denied'
  | 'failed';

// 【補足】このモジュールが投げる唯一の例外型。mcp-server.ts はこれを instanceof で判定し、
// プロトコルエラーではなく「ツールの失敗結果」としてモデルに見せる。
export class LocalDirectoryError extends Error {
  constructor(
    readonly code: LocalDirectoryErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'LocalDirectoryError';
  }
}

// 【補足】1 回のツール呼び出しで行う作業量の上限。巨大なフォルダや巨大ファイルで
// ブラウザが固まったり、LLM のコンテキストが溢れたりするのを防ぐ。
export interface LocalDirectoryLimits {
  maxListEntries: number;
  maxReadBytes: number;
  maxWriteBytes: number;
  maxSearchFiles: number;
  maxSearchBytes: number;
  maxSearchHits: number;
  maxSearchDirs: number;
}

// 【補足】既定値: 一覧 500 件、読み込み 1MB、書き込み 10MB、検索はファイル 2000 個・合計 20MB・
// ヒット 200 件・ディレクトリ 10000 個まで。
export const DEFAULT_LOCAL_DIRECTORY_LIMITS: LocalDirectoryLimits = {
  maxListEntries: 500,
  maxReadBytes: 1_000_000,
  maxWriteBytes: 10_000_000,
  maxSearchFiles: 2_000,
  maxSearchBytes: 20_000_000,
  maxSearchHits: 200,
  maxSearchDirs: 10_000,
};

export interface LocalDirectoryEntry {
  name: string;
  path: string;
  kind: 'file' | 'directory';
  size?: number;
  lastModified?: number;
}

export interface LocalReadResult {
  path: string;
  content: string;
  totalLines: number;
  returnedLines: number;
  /** True when more lines remain below the returned window. */
  /** （訳）返した範囲より後ろにまだ行が残っているとき true。 */
  truncated: boolean;
}

export interface LocalWriteResult {
  path: string;
  bytes: number;
  created: boolean;
}

export interface LocalSearchHit {
  path: string;
  line: number;
  text: string;
}

export interface LocalSearchResult {
  pattern: string;
  hits: LocalSearchHit[];
  filesScanned: number;
  bytesScanned: number;
  /** Files seen but not searched: over the read cap, binary, or unreadable. */
  /** （訳）見つけたが検索しなかったファイル数: 読み込み上限超過、バイナリ、または読めなかったもの。 */
  filesSkipped: number;
  /** Directory skeletons walked; bounded by its own cap, not maxFiles. */
  /** （訳）たどったディレクトリの数。maxFiles ではなく専用の上限で制限される。 */
  dirsScanned: number;
  truncated: boolean;
  // 【補足】どの上限で打ち切ったか（打ち切りなしなら null）。mcp-server.ts の formatHits() が注記に使う。
  truncatedBy: 'hits' | 'files' | 'bytes' | 'directories' | null;
}

export interface LocalListResult {
  entries: LocalDirectoryEntry[];
  /** True when the listing stopped at the cap and more entries exist. */
  /** （訳）上限で一覧を打ち切り、まだエントリが残っているとき true。 */
  truncated: boolean;
  limit: number;
}

/** Longest hit line we echo back, so one minified file cannot flood the reply. */
// （上の JSDoc の訳）返すヒット行の最大文字数。1 つの minify 済みファイルで応答が溢れないようにする。
const MAX_HIT_LINE_CHARS = 400;

// 【補足】`entry is X` は型ガード（type guard）。true を返した後の分岐では
// entry が X 型として扱われる（Java の instanceof + キャストを 1 つにしたようなもの）。
function isDirectoryEntry(entry: unknown): entry is LocalDirectoryHandleLike {
  return (entry as { kind?: unknown } | null)?.kind === 'directory';
}

function isFileEntry(entry: unknown): entry is LocalFileHandleLike {
  return (entry as { kind?: unknown } | null)?.kind === 'file';
}

/**
 * Split a caller-supplied path into segments under the granted root. Throws
 * `invalid_path` for anything that could escape it or that the API cannot
 * address: absolute paths, drive letters, backslashes, `..`, empty segments,
 * and control characters.
 *
 * Resolution is verbatim (no whole-input trim): `list()` and `search()` echo
 * entry names as-is, and a name with leading or trailing whitespace is legal
 * on POSIX — trimming here would resolve ` draft.md` to `draft.md` and let a
 * read-modify-write cycle clobber the wrong file.
 *
 * 日本語
 * 呼び出し側が渡したパスを、許可されたルート配下のセグメント（パス要素）の配列に分割する。
 * ルートの外へ出うるもの、あるいは API で指定できないものは `invalid_path` を投げる:
 * 絶対パス、ドライブレター、バックスラッシュ、`..`、空セグメント、制御文字。
 *
 * 解決はそのまま（入力全体の trim はしない）: `list()` と `search()` はエントリ名をそのまま返し、
 * 先頭や末尾に空白を含む名前は POSIX では正当。ここで trim すると ` draft.md` が
 * `draft.md` に解決され、読み込み→変更→書き込みの流れで別のファイルを上書きしてしまう。
 *
 * 【補足】例: "src/./app.ts" → ["src", "app.ts"]、"" や "." → []（ルート自身）、
 * "a//b" → ["a", "b"]（空セグメントは読み飛ばす）、"../x" や "/etc" → 例外。
 */
// 【補足】引数が unknown なのは、LLM 由来の JSON 値が文字列とは限らないため。
export function splitRelativePath(path: unknown): string[] {
  if (typeof path !== 'string') {
    throw new LocalDirectoryError('invalid_path', '`path` must be a string.');
  }
  const input = path;
  if (input === '' || input === '.') return [];
  if (input.includes('\\')) {
    throw new LocalDirectoryError(
      'invalid_path',
      'Backslashes are not allowed; use forward slashes.',
    );
  }
  if (input.startsWith('/')) {
    throw new LocalDirectoryError(
      'invalid_path',
      'Absolute paths are not allowed; paths are relative to the granted directory.',
    );
  }
  if (/^[a-zA-Z]:[\\/]/.test(input)) {
    throw new LocalDirectoryError(
      'invalid_path',
      'Windows drive paths are not allowed; paths are relative to the granted directory.',
    );
  }
  const segments: string[] = [];
  for (const raw of input.split('/')) {
    if (raw === '' || raw === '.') continue;
    if (raw === '..') {
      throw new LocalDirectoryError(
        'invalid_path',
        '`..` is not allowed; paths must stay inside the granted directory.',
      );
    }
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f]/.test(raw)) {
      throw new LocalDirectoryError(
        'invalid_path',
        'C0 control characters (U+0000-U+001F) are not allowed in a path.',
      );
    }
    segments.push(raw);
  }
  return segments;
}

// 【補足】File System Access API が投げる DOMException（name で種類が分かる）を、
// LLM が読める説明付きの LocalDirectoryError に変換する。
// NotFoundError → not_found、NotAllowedError/SecurityError → permission_denied（許可が取り消された可能性）、
// TypeMismatchError → not_a_directory、その他 → failed。
function toLocalDirectoryError(
  err: unknown,
  path: string,
): LocalDirectoryError {
  if (err instanceof LocalDirectoryError) return err;
  const name = (err as { name?: unknown })?.name;
  const message = err instanceof Error ? err.message : String(err);
  if (name === 'NotFoundError') {
    return new LocalDirectoryError(
      'not_found',
      `No such file or directory: ${path}`,
    );
  }
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return new LocalDirectoryError(
      'permission_denied',
      `Permission denied for ${path} (${message}). The directory grant may have been revoked; reconnect it.`,
    );
  }
  if (name === 'TypeMismatchError') {
    return new LocalDirectoryError(
      'not_a_directory',
      `Not a directory: ${path}`,
    );
  }
  return new LocalDirectoryError('failed', `${path}: ${message}`);
}

/**
 * `getFileHandle` throws TypeMismatchError when the name resolves to a
 * DIRECTORY, so at file-expecting sites the generic mapping would report the
 * exact opposite of what happened.
 *
 * 日本語
 * `getFileHandle` は名前がディレクトリに解決されたとき TypeMismatchError を投げるので、
 * ファイルを期待する箇所で汎用の変換を使うと、実際に起きたことの正反対
 * （「ディレクトリではない」）を報告してしまう。そのため not_a_file に変換する。
 */
function toFileExpectingError(err: unknown, path: string): LocalDirectoryError {
  if ((err as { name?: unknown })?.name === 'TypeMismatchError') {
    return new LocalDirectoryError(
      'not_a_file',
      `${path} is a directory, not a file.`,
    );
  }
  return toLocalDirectoryError(err, path);
}

// 【補足】許可されたディレクトリ 1 つを表すクラス。root は FileSystemDirectoryHandle、
// limits は作業量上限（省略時は既定値）。生成元: useLocalFilesBridge.ts / useManagedLocalFilesBridge.ts。
export class LocalDirectory {
  constructor(
    private readonly root: LocalDirectoryHandleLike,
    private readonly limits: LocalDirectoryLimits = DEFAULT_LOCAL_DIRECTORY_LIMITS,
  ) {}

  /** Display name of the granted root (the directory's own name). */
  // （上の JSDoc の訳）許可されたルートの表示名（ディレクトリ自身の名前）。`get` はゲッター（プロパティ風に読める）。
  get name(): string {
    return this.root.name;
  }

  // 【補足】セグメントを 1 つずつたどってディレクトリハンドルを得る。create=true なら途中の
  // ディレクトリを作成する（write 用）。path はエラーメッセージ用の元のパス文字列。
  private async resolveDirectory(
    segments: readonly string[],
    path: string,
    create: boolean,
  ): Promise<LocalDirectoryHandleLike> {
    let dir = this.root;
    for (const segment of segments) {
      try {
        dir = await dir.getDirectoryHandle(segment, { create });
      } catch (err) {
        throw toLocalDirectoryError(err, path);
      }
    }
    return dir;
  }

  // 【補足】ディレクトリ 1 階層分のエントリ一覧を返す（再帰しない）。
  // `for await ... of dir.values()` は非同期イテレータで、エントリを 1 件ずつ非同期に取り出す。
  async list(path: string, limit?: number): Promise<LocalListResult> {
    const segments = splitRelativePath(path);
    const dir = await this.resolveDirectory(segments, path, false);
    // A non-positive or non-finite limit falls back to the default rather than
    // clamping to zero: a zero cap would report a non-empty directory as empty.
    // A fractional limit truncates to zero the same way, so floor at one.
    // 日本語
    // 0 以下や有限でない limit はゼロに丸めず既定値にフォールバックする: 上限 0 だと、
    // 空でないディレクトリが空と報告されてしまう。小数の limit も同様に 0 に切り捨てられうるので、最低 1 にする。
    const requested =
      typeof limit === 'number' && Number.isFinite(limit) && limit > 0
        ? Math.max(1, Math.trunc(limit))
        : this.limits.maxListEntries;
    const max = Math.min(requested, this.limits.maxListEntries);
    const entries: LocalDirectoryEntry[] = [];
    let truncated = false;
    try {
      for await (const entry of dir.values()) {
        if (entries.length >= max) {
          truncated = true;
          break;
        }
        if (isDirectoryEntry(entry)) {
          entries.push({
            name: entry.name,
            path: joinPath(segments, entry.name),
            kind: 'directory',
          });
        } else if (isFileEntry(entry)) {
          const entryPath = joinPath(segments, entry.name);
          // A file's size needs getFile(); report the entry without it rather
          // than failing the whole listing on one unreadable file.
          // 日本語
          // ファイルのサイズを得るには getFile() が必要。読めないファイルが 1 つあっても一覧全体を
          // 失敗させず、サイズ無しでエントリを報告する。
          try {
            const file = await entry.getFile();
            entries.push({
              name: entry.name,
              path: entryPath,
              kind: 'file',
              size: file.size,
              lastModified: file.lastModified,
            });
          } catch {
            entries.push({ name: entry.name, path: entryPath, kind: 'file' });
          }
        }
      }
    } catch (err) {
      // A grant revoked mid-enumeration is a filesystem problem, i.e. a tool
      // result with a recovery hint, not a raw protocol error.
      // 日本語
      // 列挙中に許可が取り消されたのはファイルシステムの問題、つまり復旧のヒント付きの
      // ツール結果として返すべきもので、生のプロトコルエラーではない。
      throw toLocalDirectoryError(err, path);
    }
    // Code-unit order, not localeCompare: a listing the model reads must be
    // byte-stable across environments, and the default locale collation is not.
    // 日本語
    // localeCompare ではなくコードユニット順で並べる: モデルが読む一覧は環境をまたいで
    // 安定していなければならないが、既定ロケールの照合順序はそうではない。
    entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    // Truncation is a field, not a synthetic entry: a fake "truncated" line
    // that looks like a directory invites the agent to list a path that does
    // not exist. The caller renders the note.
    // 日本語
    // 打ち切りは擬似エントリではなくフィールドで表す: ディレクトリに見える偽の "truncated" 行があると、
    // エージェントが存在しないパスを一覧しようとしてしまう。注記は呼び出し側（mcp-server.ts）が描画する。
    return { entries, truncated, limit: max };
  }

  // 【補足】テキストファイルを読み、offset（0 始まりの行番号）から limit 行を返す。
  // 手順: 1. パス検証 → 2. 親ディレクトリ解決 → 3. サイズ上限チェック → 4. UTF-8 厳格デコード
  // → 5. NUL バイトでバイナリ判定 → 6. 行単位で切り出し。
  async read(
    path: string,
    offset = 0,
    limit?: number,
  ): Promise<LocalReadResult> {
    const segments = splitRelativePath(path);
    if (segments.length === 0) {
      throw new LocalDirectoryError('invalid_path', '`path` must name a file.');
    }
    const name = segments[segments.length - 1]!;
    const dir = await this.resolveDirectory(
      segments.slice(0, -1),
      dirnameOf(path),
      false,
    );
    let file: LocalFileLike;
    try {
      const handle = await dir.getFileHandle(name);
      file = await handle.getFile();
    } catch (err) {
      throw toFileExpectingError(err, path);
    }
    if (file.size > this.limits.maxReadBytes) {
      throw new LocalDirectoryError(
        'too_large',
        `${path} is ${file.size} bytes, over the ${this.limits.maxReadBytes}-byte read limit. Narrow the request or handle this file another way.`,
      );
    }
    let content: string;
    try {
      // `text()` is a lossy UTF-8 decode that never throws: a Latin-1 or GBK
      // file would come back as U+FFFD mojibake, and the read-modify-write
      // cycle write_file mandates would then replace the original bytes
      // irrecoverably. Decode strictly and refuse instead.
      // 日本語
      // `text()` は例外を投げない「不可逆な」UTF-8 デコード: Latin-1 や GBK のファイルは
      // U+FFFD の文字化けになって返り、write_file が必須とする「読んで→変更して→書く」流れで
      // 元のバイト列が取り返しのつかない形で置き換わってしまう。厳格にデコードし、無理なら拒否する。
      // 【補足】fatal: true の TextDecoder は不正なバイト列で TypeError を投げる。下の catch でそれを
      // binary_content に変換している。
      content = new TextDecoder('utf-8', { fatal: true }).decode(
        await file.arrayBuffer(),
      );
    } catch (err) {
      if (err instanceof TypeError) {
        throw new LocalDirectoryError(
          'binary_content',
          `${path} is not valid UTF-8 text; it cannot be returned as text.`,
        );
      }
      throw toLocalDirectoryError(err, path);
    }
    if (content.includes('\u0000')) {
      throw new LocalDirectoryError(
        'binary_content',
        `${path} looks like a binary file (NUL byte); it cannot be returned as text.`,
      );
    }
    const lines = content.split('\n');
    const start = Math.max(0, Math.trunc(offset) || 0);
    const count =
      limit === undefined || !Number.isFinite(limit) || limit <= 0
        ? lines.length
        : Math.max(1, Math.trunc(limit));
    const window = lines.slice(start, start + count);
    return {
      path,
      content: window.join('\n'),
      totalLines: lines.length,
      returnedLines: window.length,
      truncated: start + window.length < lines.length,
    };
  }

  // 【補足】ファイル全体を content で上書き（無ければ作成）する。部分編集はしない。
  // 戻り値の created は新規作成だったかどうか（mcp-server.ts で "Created"/"Wrote" の表示に使う）。
  async write(path: string, content: string): Promise<LocalWriteResult> {
    const segments = splitRelativePath(path);
    if (segments.length === 0) {
      throw new LocalDirectoryError('invalid_path', '`path` must name a file.');
    }
    if (typeof content !== 'string') {
      throw new LocalDirectoryError(
        'invalid_path',
        '`content` must be a string.',
      );
    }
    const encoded = new TextEncoder().encode(content);
    // TextEncoder silently replaces unpaired surrogates with U+FFFD: the file
    // would receive different bytes than requested while the tool reports a
    // successful write. Reject exactly what the read side refuses to decode.
    // `ignoreBOM: true` keeps a leading U+FEFF: the decoder would otherwise
    // strip it, and valid content starting with a BOM would fail this check.
    // 日本語
    // TextEncoder は対になっていないサロゲート（unpaired surrogate）を黙って U+FFFD に置き換える:
    // ファイルには要求と違うバイトが書かれるのに、ツールは書き込み成功と報告してしまう。
    // 読み込み側がデコードを拒否するものと全く同じものをここで拒否する。
    // `ignoreBOM: true` は先頭の U+FEFF を保持する: そうしないとデコーダが BOM を除去してしまい、
    // BOM で始まる正当な内容がこのチェックに失敗する。
    // 【補足】つまり「エンコード→厳格デコードして元の文字列に戻るか」で往復一致を確認している。
    if (
      new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
        encoded,
      ) !== content
    ) {
      throw new LocalDirectoryError(
        'invalid_path',
        `${path} content contains unpaired surrogates; it cannot be written as UTF-8 text.`,
      );
    }
    const bytes = encoded.length;
    if (bytes > this.limits.maxWriteBytes) {
      throw new LocalDirectoryError(
        'too_large',
        `${path} would write ${bytes} bytes, over the ${this.limits.maxWriteBytes}-byte write limit.`,
      );
    }
    const name = segments[segments.length - 1]!;
    // Intermediate directories are created, matching the built-in write_file.
    // 途中のディレクトリは作成する（組み込みの write_file ツールと同じ挙動）。
    const dir = await this.resolveDirectory(
      segments.slice(0, -1),
      dirnameOf(path),
      true,
    );
    let created = true;
    try {
      await dir.getFileHandle(name);
      created = false;
    } catch {
      // Absent — createWritable below creates it.
      // 存在しない — 下の createWritable で作成される。
    }
    let writer: LocalFileWriterLike | undefined;
    try {
      const handle = await dir.getFileHandle(name, { create: true });
      writer = await handle.createWritable();
      await writer.write(content);
      await writer.close();
      writer = undefined;
      return { path, bytes, created };
    } catch (err) {
      throw toFileExpectingError(err, path);
    } finally {
      // A half-written file is worse than no file: never leave the stream open.
      // 書きかけのファイルは無いより悪い: ストリームを開いたままにしない。
      // 【補足】正常終了時は writer = undefined にしてあるので、ここで close するのは失敗時だけ。
      // `?.` はオプショナルチェーン（undefined なら呼ばない）、`.catch(() => {})` は二重エラーを握りつぶす。
      // 【推測】File System Access API の書き込みは一時ファイルに行われ close() 時に確定する仕様のため、
      // 失敗後に close() すると途中までの内容が確定しうる（abort() ではない）。英語コメントの意図とは若干ずれる可能性がある。
      await writer?.close().catch(() => {});
    }
  }

  /**
   * Literal substring search (case-sensitive) over text files. Not a regex:
   * a model-supplied pattern is untrusted input, and a literal scan has no
   * catastrophic-backtracking failure mode.
   *
   * 日本語
   * テキストファイルに対するリテラル文字列の部分一致検索（大文字小文字を区別）。正規表現ではない:
   * モデルが渡すパターンは信頼できない入力であり、リテラル走査なら
   * 破滅的バックトラック（catastrophic backtracking: ReDoS）で固まることがない。
   *
   * 【補足】幅優先探索でディレクトリを走査し、ファイル数・総バイト数・ヒット数・ディレクトリ数の
   * 4 つの予算（budget）のどれかを使い切ったら打ち切って truncatedBy に理由を記録する。
   */
  async search(
    pattern: string,
    options: { path?: string; maxFiles?: number; maxBytes?: number } = {},
  ): Promise<LocalSearchResult> {
    if (typeof pattern !== 'string' || pattern === '') {
      throw new LocalDirectoryError(
        'invalid_path',
        '`pattern` must be a non-empty string.',
      );
    }
    // Matching is per line, so a multi-line pattern can never hit; scanning
    // to a definitive "No match" would be a silent false negative. A NUL byte
    // is the same class: every file containing one is skipped as binary, and
    // no file that reaches matching can contain one.
    // 日本語
    // 照合は 1 行ずつなので、複数行のパターンは絶対にヒットしない。最後まで走査して
    // 確定的な「一致なし」を返すのは、黙った偽陰性になる。NUL バイトも同類: NUL を含むファイルは
    // すべてバイナリとしてスキップされるので、照合まで到達するファイルが NUL を含むことはない。
    if (pattern.includes('\n') || pattern.includes('\u0000')) {
      throw new LocalDirectoryError(
        'invalid_path',
        'Multi-line or NUL-bearing patterns are not supported: search matches one line at a time and never opens binary files.',
      );
    }
    const segments = splitRelativePath(options.path ?? '');
    const root = await this.resolveDirectory(
      segments,
      options.path ?? '',
      false,
    );
    const maxFiles = Math.min(
      options.maxFiles ?? this.limits.maxSearchFiles,
      this.limits.maxSearchFiles,
    );
    const maxBytes = Math.min(
      options.maxBytes ?? this.limits.maxSearchBytes,
      this.limits.maxSearchBytes,
    );
    // 【補足】集計用カウンタ。filesExamined/dirsExamined は「作業量」の上限判定用、
    // filesScanned は実際に中身を検索したファイル数（報告用）で、意味が異なる。
    const hits: LocalSearchHit[] = [];
    let filesScanned = 0;
    let filesExamined = 0;
    let dirsExamined = 0;
    let bytesScanned = 0;
    let filesSkipped = 0;
    let truncatedBy: LocalSearchResult['truncatedBy'] = null;

    // Breadth-first so a deep node_modules cannot starve the top of the tree.
    // 幅優先にすることで、深い node_modules がツリー上位の走査を飢えさせないようにする。
    // 【補足】queue.shift() で先頭から取り出し、見つけたサブディレクトリは末尾に push する（FIFO = 幅優先）。
    const queue: Array<{ dir: LocalDirectoryHandleLike; prefix: string[] }> = [
      { dir: root, prefix: segments },
    ];
    try {
      while (queue.length > 0 && truncatedBy === null) {
        const { dir, prefix } = queue.shift()!;
        for await (const entry of dir.values()) {
          if (truncatedBy !== null) break;
          if (isDirectoryEntry(entry)) {
            // No other cap fires on a directory entry, and each skeleton
            // costs a values() round trip, so without a bound of its own a
            // huge near-file-less grant could keep one tool call walking
            // long after the file, byte and hit budgets were spent.
            // 日本語
            // ディレクトリのエントリには他の上限が一切かからず、しかも 1 つたどるごとに values() の
            // 往復コストがかかる。専用の上限が無いと、ファイルがほとんど無い巨大な許可フォルダでは、
            // ファイル・バイト・ヒットの予算を使い切った後も 1 回のツール呼び出しが延々と走査を続けうる。
            if (dirsExamined >= this.limits.maxSearchDirs) {
              truncatedBy = 'directories';
              break;
            }
            dirsExamined += 1;
            queue.push({ dir: entry, prefix: [...prefix, entry.name] });
            continue;
          }
          if (!isFileEntry(entry)) continue;
          if (filesExamined >= maxFiles) {
            truncatedBy = 'files';
            break;
          }
          const entryPath = joinPath(prefix, entry.name);
          // filesExamined bounds the work (every getFile() costs a round
          // trip), so the attempt counts, not the success — otherwise a
          // mid-scan revocation pays a failing round trip per file beyond
          // the cap. Includes files we then skip.
          // 日本語
          // filesExamined は作業量を制限するもの（getFile() のたびに往復コストがかかる）なので、
          // 成功ではなく試行を数える — そうしないと、走査中に許可が取り消された場合、上限を超えた
          // ファイルごとに失敗する往復を払い続けることになる。後でスキップするファイルも含む。
          filesExamined += 1;
          let file: LocalFileLike;
          try {
            file = await entry.getFile();
          } catch {
            filesSkipped += 1;
            continue;
          }
          // Skipped files are counted, not silently invisible: without this a
          // "no match" could mean "the only copy was a 4 MB bundle we never
          // opened", which would send the agent to the wrong conclusion.
          // 日本語
          // スキップしたファイルは黙って見えなくするのではなく数える: そうしないと「一致なし」が
          // 「唯一の該当箇所は開いてもいない 4MB のバンドルの中だった」を意味しうり、エージェントを誤った結論に導く。
          if (file.size > this.limits.maxReadBytes) {
            filesSkipped += 1;
            continue;
          }
          if (bytesScanned + file.size > maxBytes) {
            truncatedBy = 'bytes';
            break;
          }
          // bytesScanned is a budget account (the bytes really were pulled);
          // filesScanned counts only files actually searched, so it never
          // overlaps filesSkipped.
          // 日本語
          // bytesScanned は予算の勘定（実際にそのバイト数を読み込んだ）。filesScanned は
          // 実際に検索したファイルだけを数えるので、filesSkipped と重複しない。
          bytesScanned += file.size;
          let content: string;
          try {
            // Strict decode like read(): undecodable bytes would scan as
            // mojibake and report a false "No match" over a file read()
            // correctly refuses.
            // 日本語
            // read() と同様に厳格デコードする: デコードできないバイトを文字化けのまま走査すると、
            // read() が正しく拒否するファイルについて誤った「一致なし」を報告してしまう。
            content = new TextDecoder('utf-8', { fatal: true }).decode(
              await file.arrayBuffer(),
            );
          } catch {
            filesSkipped += 1;
            continue;
          }
          if (content.includes('\u0000')) {
            filesSkipped += 1;
            continue;
          }
          filesScanned += 1;
          const lines = content.split('\n');
          for (let i = 0; i < lines.length; i++) {
            const text = lines[i]!;
            if (!text.includes(pattern)) continue;
            hits.push({
              path: entryPath,
              line: i + 1,
              text:
                text.length > MAX_HIT_LINE_CHARS
                  ? `${text.slice(0, MAX_HIT_LINE_CHARS)}…`
                  : text,
            });
            if (hits.length >= this.limits.maxSearchHits) {
              truncatedBy = 'hits';
              break;
            }
          }
        }
      }
    } catch (err) {
      // A grant revoked mid-scan is a filesystem problem, i.e. a tool result
      // with a recovery hint, not a raw protocol error.
      // 日本語
      // 走査中に許可が取り消されたのはファイルシステムの問題、つまり復旧のヒント付きの
      // ツール結果として返すべきもので、生のプロトコルエラーではない。
      throw toLocalDirectoryError(err, options.path ?? '');
    }
    return {
      pattern,
      hits,
      filesScanned,
      bytesScanned,
      filesSkipped,
      dirsScanned: dirsExamined,
      truncated: truncatedBy !== null,
      truncatedBy,
    };
  }
}

// 【補足】セグメント配列と名前を "/" 区切りの相対パスにする（ルート直下なら名前のみ）。
function joinPath(segments: readonly string[], name: string): string {
  return segments.length === 0 ? name : `${segments.join('/')}/${name}`;
}

// 【補足】エラーメッセージ用に親ディレクトリのパスを得る（親がルートなら "."）。
function dirnameOf(path: string): string {
  const index = path.lastIndexOf('/');
  return index <= 0 ? '.' : path.slice(0, index);
}
