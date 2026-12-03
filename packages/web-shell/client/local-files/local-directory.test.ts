// 【補足】このファイルの役割: local-directory.ts の LocalDirectory（ユーザーが許可したフォルダに対する
// list/read/write/search の実装）と splitRelativePath（相対パスの検証・分割）のテスト。
// LocalDirectory は mcp-server.ts の LocalFilesMcpServer から呼ばれ、結果はモデル（LLM）に返る。
// ブラウザの File System Access API（FileSystemDirectoryHandle 等）は Node に無いため、
// 下の FakeFile / FakeWriter / FakeFileHandle / FakeDir でメモリ上のフォルダツリーを再現する。
// 主な検証観点:
//   1. パスの安全性（ルート外への脱出、絶対パス、Windows 形式の拒否）
//   2. 各操作の上限（件数・バイト数・ディレクトリ数）と「打ち切られたこと」の報告
//   3. 文字コード（不正 UTF-8・バイナリ・BOM・サロゲート）で内容を壊さないこと
//   4. DOMException 名（NotFoundError 等）を code 付きの LocalDirectoryError に変換すること
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LOCAL_DIRECTORY_LIMITS,
  LocalDirectory,
  LocalDirectoryError,
  splitRelativePath,
  type LocalDirectoryHandleLike,
  type LocalFileHandleLike,
  type LocalFileLike,
  type LocalFileWriterLike,
} from './local-directory.js';

// 【補足】ブラウザの DOMException を模したエラー。実装は err.name（'NotFoundError' 等）で分岐するため name だけ設定する。
function domError(name: string, message = name): Error {
  return Object.assign(new Error(message), { name });
}

// 【補足】File の偽物。rawBytes を渡すと任意のバイト列（不正 UTF-8 等）を再現できる。
class FakeFile implements LocalFileLike {
  lastModified = 1_700_000_000_000;
  type = 'text/plain';
  constructor(
    public content: string,
    private readonly rawBytes?: Uint8Array,
  ) {}
  get size(): number {
    return (
      this.rawBytes?.byteLength ?? new TextEncoder().encode(this.content).length
    );
  }
  async text(): Promise<string> {
    // Lossy on purpose, mirroring the real File API.
    // 本物の File API と同じく、わざと損失のある（不正バイトを置換文字にする）デコードをする。
    return this.rawBytes
      ? new TextDecoder().decode(this.rawBytes)
      : this.content;
  }
  async arrayBuffer(): Promise<ArrayBuffer> {
    const bytes = this.rawBytes ?? new TextEncoder().encode(this.content);
    return bytes.slice().buffer as ArrayBuffer;
  }
}

// 【補足】createWritable() が返す書き込みストリームの偽物。write で内容を置き換え、close を記録する。
class FakeWriter implements LocalFileWriterLike {
  closed = false;
  constructor(private readonly file: FakeFile) {}
  async write(data: string): Promise<void> {
    this.file.content = data;
  }
  async close(): Promise<void> {
    this.closed = true;
  }
}

class FakeFileHandle implements LocalFileHandleLike {
  readonly kind = 'file';
  constructor(
    readonly name: string,
    readonly file: FakeFile,
  ) {}
  async getFile(): Promise<LocalFileLike> {
    return this.file;
  }
  async createWritable(): Promise<LocalFileWriterLike> {
    return new FakeWriter(this.file);
  }
}

// 【補足】ディレクトリの偽物。子ディレクトリとファイルを Map で持つ。
// getDirectoryHandle/getFileHandle は本物と同じく、種類違いなら TypeMismatchError、
// 存在せず create 指定もなければ NotFoundError を投げる。
class FakeDir implements LocalDirectoryHandleLike {
  readonly kind = 'directory';
  readonly dirs = new Map<string, FakeDir>();
  readonly files = new Map<string, FakeFileHandle>();
  constructor(readonly name: string) {}

  // 【補足】テスト準備・検証用: 'a/b' のようなパスで既存のサブディレクトリを辿る。
  dir(path: string): FakeDir {
    return path
      .split('/')
      .filter(Boolean)
      .reduce<FakeDir>((current, segment) => {
        const next = current.dirs.get(segment);
        if (!next) throw new Error(`test setup: no such dir ${path}`);
        return next;
      }, this);
  }

  // 【補足】テスト準備用: 途中のディレクトリを作りながらファイルを追加する。this を返すのでメソッドチェーンできる。
  withFile(path: string, content: string): this {
    const segments = path.split('/');
    const name = segments.pop()!;
    const parent =
      segments.length === 0
        ? this
        : segments.reduce((dir, segment) => {
            let next = dir.dirs.get(segment);
            if (!next) {
              next = new FakeDir(segment);
              dir.dirs.set(segment, next);
            }
            return next;
          }, this);
    parent.files.set(name, new FakeFileHandle(name, new FakeFile(content)));
    return this;
  }

  async getDirectoryHandle(
    name: string,
    options?: { create?: boolean },
  ): Promise<LocalDirectoryHandleLike> {
    const existing = this.dirs.get(name);
    if (existing) return existing;
    const fileHere = this.files.get(name);
    if (fileHere) throw domError('TypeMismatchError');
    if (options?.create !== true) throw domError('NotFoundError');
    const created = new FakeDir(name);
    this.dirs.set(name, created);
    return created;
  }

  async getFileHandle(
    name: string,
    options?: { create?: boolean },
  ): Promise<LocalFileHandleLike> {
    const existing = this.files.get(name);
    if (existing) return existing;
    if (this.dirs.has(name)) throw domError('TypeMismatchError');
    if (options?.create !== true) throw domError('NotFoundError');
    const created = new FakeFileHandle(name, new FakeFile(''));
    this.files.set(name, created);
    return created;
  }

  // 【補足】本物の FileSystemDirectoryHandle.values() は非同期イテレータ（for await ... of で回す）。
  // その最小限の実装で、ディレクトリ→ファイルの順に返す。
  values(): AsyncIterableIterator<unknown> {
    const entries: unknown[] = [...this.dirs.values(), ...this.files.values()];
    let index = 0;
    return {
      next: async () =>
        index < entries.length
          ? { value: entries[index++], done: false }
          : { value: undefined, done: true },
      [Symbol.asyncIterator]() {
        return this;
      },
    };
  }
}

// 【補足】多くのテストが使う標準ツリー。notes/binary.bin は NUL を含み「バイナリ」と判定される想定。
function tree(): FakeDir {
  return new FakeDir('ai_coding')
    .withFile('README.md', '# hello\nworld\n')
    .withFile('src/main.ts', 'const a = 1;\nexport default a;\n')
    .withFile('src/util/paths.ts', 'export const sep = "/";\n')
    .withFile('notes/binary.bin', 'head\u0000tail');
}

describe('splitRelativePath', () => {
  it('accepts relative paths and normalizes empty and dot segments', () => {
    expect(splitRelativePath('')).toEqual([]);
    expect(splitRelativePath('.')).toEqual([]);
    expect(splitRelativePath('src/main.ts')).toEqual(['src', 'main.ts']);
    expect(splitRelativePath('./src//main.ts')).toEqual(['src', 'main.ts']);
    // Verbatim: list()/search() echo names as-is, and whitespace-padded names
    // are legal on POSIX — trimming would resolve one name to another file.
    // 加工しない: list()/search() は名前をそのまま返し、前後に空白のある名前は POSIX では正当。
    // trim すると別のファイルを指してしまう。
    expect(splitRelativePath('  src/main.ts  ')).toEqual([
      '  src',
      'main.ts  ',
    ]);
  });

  // 【補足】許可フォルダの外に出られる（パストラバーサル）パスや、絶対パス・Windows 形式・制御文字は
  // すべて code='invalid_path' で拒否する。セキュリティ上の重要な境界。
  it.each([
    ['parent escape', '../etc/passwd'],
    ['embedded parent escape', 'src/../../etc/passwd'],
    ['absolute posix path', '/etc/passwd'],
    ['windows drive path', 'C:\\Users\\me\\file.txt'],
    ['windows drive path with forward slash', 'C:/Users/me/file.txt'],
    ['backslash separator', 'src\\main.ts'],
    ['control character', 'src/ma\u0000in.ts'],
  ])('rejects %s', async (_label, path) => {
    expect(() => splitRelativePath(path)).toThrowError(LocalDirectoryError);
    try {
      splitRelativePath(path);
    } catch (err) {
      expect((err as LocalDirectoryError).code).toBe('invalid_path');
    }
  });

  it('rejects a non-string path', () => {
    expect(() => splitRelativePath(42)).toThrowError(/must be a string/);
  });

  it('does not reject a literal percent sign (paths are never URL-decoded)', () => {
    expect(splitRelativePath('100%/done.txt')).toEqual(['100%', 'done.txt']);
  });

  it('accepts a colon inside a relative name (not a drive form)', () => {
    expect(splitRelativePath('a:b.txt')).toEqual(['a:b.txt']);
    expect(splitRelativePath('notes/todo:urgent.md')).toEqual([
      'notes',
      'todo:urgent.md',
    ]);
  });
});

describe('LocalDirectory.list', () => {
  it('lists the granted root with kinds, sizes and sorted paths', async () => {
    const { entries } = await new LocalDirectory(tree()).list('');
    expect(entries.map((entry) => `${entry.kind} ${entry.path}`)).toEqual([
      'file README.md',
      'directory notes',
      'directory src',
    ]);
    const readme = entries.find((e) => e.path === 'README.md');
    expect(readme?.size).toBe(
      new TextEncoder().encode('# hello\nworld\n').length,
    );
    expect(readme?.lastModified).toBe(1_700_000_000_000);
  });

  it('lists a nested directory', async () => {
    const { entries } = await new LocalDirectory(tree()).list('src');
    expect(entries.map((e) => e.path)).toEqual(['src/main.ts', 'src/util']);
  });

  // 【補足】件数上限で打ち切ったことは truncated フィールドで表し、「…」のような偽エントリは混ぜない。
  it('reports truncation as a field, not as a synthetic entry', async () => {
    const result = await new LocalDirectory(tree()).list('', 1);
    expect(result.entries).toHaveLength(1);
    expect(result.truncated).toBe(true);
    expect(result.limit).toBe(1);
    // A fake "... truncated" entry would look like a path the agent could list.
    // 偽の「... truncated」エントリがあると、エージェントはそれを一覧可能なパスだと思ってしまう。
    expect(result.entries.every((e) => !e.name.startsWith('…'))).toBe(true);
  });

  // 【補足】呼び出し側（モデル）が大きな limit を指定しても、設定上限 maxListEntries を超えない。
  it('never exceeds the configured cap even when asked to', async () => {
    const dir = new LocalDirectory(tree(), {
      ...DEFAULT_LOCAL_DIRECTORY_LIMITS,
      maxListEntries: 2,
    });
    const result = await dir.list('', 999);
    expect(result.entries).toHaveLength(2);
    expect(result.limit).toBe(2);
    expect(result.truncated).toBe(true);
  });

  it('ignores a non-positive limit instead of reporting a full directory as empty', async () => {
    const dir = new LocalDirectory(tree());
    for (const limit of [0, -5, Number.NaN]) {
      const result = await dir.list('', limit);
      expect(result.entries.length).toBeGreaterThan(0);
      expect(result.truncated).toBe(false);
    }
  });

  it('floors a fractional limit at one entry', async () => {
    // Math.trunc(0.5) is 0: without the floor a non-empty directory would be
    // reported as empty.
    // Math.trunc(0.5) は 0 になる。最小 1 件に切り上げないと、中身のあるディレクトリが空と報告されてしまう。
    const result = await new LocalDirectory(tree()).list('', 0.5);
    expect(result.entries).toHaveLength(1);
    expect(result.truncated).toBe(true);
    expect(result.limit).toBe(1);
  });

  // 【補足】列挙の途中で権限が取り消された/フォルダが消された場合、async generator（async function*）で
  // 1 件返した後に例外を投げて再現し、permission_denied / not_found の LocalDirectoryError になることを確認する。
  it('maps an enumeration failure to a tool error, not a protocol error', async () => {
    const revoked = Object.assign(tree(), {
      values: () => {
        async function* gen(): AsyncGenerator<unknown> {
          yield undefined;
          throw domError('NotAllowedError', 'grant revoked mid-scan');
        }
        return gen() as unknown as AsyncIterableIterator<unknown>;
      },
    });
    await expect(new LocalDirectory(revoked).list('')).rejects.toMatchObject({
      code: 'permission_denied',
    });
    await expect(
      new LocalDirectory(revoked).search('needle'),
    ).rejects.toMatchObject({ code: 'permission_denied' });

    const deleted = Object.assign(tree(), {
      values: () => {
        async function* gen(): AsyncGenerator<unknown> {
          yield undefined;
          throw domError('NotFoundError', 'directory deleted mid-scan');
        }
        return gen() as unknown as AsyncIterableIterator<unknown>;
      },
    });
    await expect(new LocalDirectory(deleted).list('')).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  it('maps a missing directory to not_found', async () => {
    await expect(new LocalDirectory(tree()).list('nope')).rejects.toMatchObject(
      {
        code: 'not_found',
      },
    );
  });

  it('maps a file used as a directory to not_a_directory', async () => {
    await expect(
      new LocalDirectory(tree()).list('README.md/inner'),
    ).rejects.toMatchObject({ code: 'not_a_directory' });
  });
});

describe('LocalDirectory.read', () => {
  it('reads a whole file', async () => {
    const result = await new LocalDirectory(tree()).read('README.md');
    expect(result.content).toBe('# hello\nworld\n');
    expect(result.truncated).toBe(false);
    expect(result.totalLines).toBe(3);
  });

  it('maps reading a directory to not_a_file', async () => {
    await expect(new LocalDirectory(tree()).read('src')).rejects.toMatchObject({
      code: 'not_a_file',
      message: 'src is a directory, not a file.',
    });
  });

  it('pages with offset and limit and reports that more remains', async () => {
    const result = await new LocalDirectory(tree()).read('src/main.ts', 1, 1);
    expect(result.content).toBe('export default a;');
    expect(result.returnedLines).toBe(1);
    expect(result.truncated).toBe(true);
  });

  it('refuses a file over the byte cap and names both numbers', async () => {
    const dir = new LocalDirectory(tree(), {
      ...DEFAULT_LOCAL_DIRECTORY_LIMITS,
      maxReadBytes: 5,
    });
    await expect(dir.read('README.md')).rejects.toMatchObject({
      code: 'too_large',
    });
    await expect(dir.read('README.md')).rejects.toThrow(/14 bytes.*5-byte/);
  });

  // 【補足】mojibake = 文字化け。NUL を含むファイルはバイナリとして binary_content で拒否する。
  it('refuses binary content instead of returning mojibake', async () => {
    await expect(
      new LocalDirectory(tree()).read('notes/binary.bin'),
    ).rejects.toMatchObject({ code: 'binary_content' });
  });

  it('refuses invalid UTF-8 without NUL instead of returning replacement chars', async () => {
    // A lossy decode would return U+FFFD mojibake, and write_file's
    // read-modify-write cycle would then replace the original bytes.
    // 損失のあるデコードをすると U+FFFD（置換文字）だらけの文字化けを返し、
    // write_file による「読んで→直して→書く」サイクルで元のバイト列が上書きされてしまう。
    // 【補足】0xe9 は Latin-1 の「é」で、UTF-8 としては不正なバイト。
    const root = tree();
    root
      .dir('notes')
      .files.set(
        'latin1.txt',
        new FakeFileHandle(
          'latin1.txt',
          new FakeFile('', new Uint8Array([0x63, 0x61, 0x66, 0xe9])),
        ),
      );
    await expect(
      new LocalDirectory(root).read('notes/latin1.txt'),
    ).rejects.toMatchObject({ code: 'binary_content' });
  });

  it('maps a missing file to not_found', async () => {
    await expect(
      new LocalDirectory(tree()).read('src/missing.ts'),
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  // 【補足】パス検証はファイルシステムに触れる前に行う（脱出パスで何かが作られたりしない）。
  it('rejects a path that escapes the root before touching the filesystem', async () => {
    await expect(
      new LocalDirectory(tree()).read('../../etc/passwd'),
    ).rejects.toMatchObject({ code: 'invalid_path' });
  });
});

describe('LocalDirectory.write', () => {
  it('creates a new file and reports it as created', async () => {
    const root = tree();
    const result = await new LocalDirectory(root).write('out.txt', 'hi');
    expect(result).toEqual({ path: 'out.txt', bytes: 2, created: true });
    expect(root.files.get('out.txt')?.file.content).toBe('hi');
  });

  it('overwrites an existing file and reports created false', async () => {
    const root = tree();
    const result = await new LocalDirectory(root).write('README.md', '# bye\n');
    expect(result.created).toBe(false);
    expect(root.files.get('README.md')?.file.content).toBe('# bye\n');
  });

  it('maps writing a directory to not_a_file', async () => {
    await expect(
      new LocalDirectory(tree()).write('src', 'x'),
    ).rejects.toMatchObject({ code: 'not_a_file' });
  });

  // 【補足】JS の文字列は UTF-16。対になっていないサロゲート（0xD800 単独）は UTF-8 に正しく変換できず
  // 文字化けして書き込まれるため拒否する。ファイルが作られないことも確認。
  it('refuses content with unpaired surrogates instead of committing mojibake', async () => {
    const root = tree();
    const lone = String.fromCharCode(0xd800);
    await expect(
      new LocalDirectory(root).write('out.txt', `a${lone}b`),
    ).rejects.toMatchObject({ code: 'invalid_path' });
    expect(root.files.has('out.txt')).toBe(false);
  });

  // 【補足】BOM（U+FEFF、UTF-8 で 3 バイト）付きの内容は勝手に除去せずそのまま書く。
  // 以下 3 テストで「先頭 BOM」「BOM のみ」「途中の BOM」を確認する（bytes は UTF-8 換算のバイト数）。
  it('writes content starting with a UTF-8 BOM verbatim', async () => {
    const root = tree();
    const bom = String.fromCodePoint(0xfeff);
    const result = await new LocalDirectory(root).write(
      'README.md',
      `${bom}hello\n`,
    );
    expect(result).toEqual({ path: 'README.md', bytes: 9, created: false });
    expect(root.files.get('README.md')?.file.content).toBe(`${bom}hello\n`);
  });

  it('writes content that is only a UTF-8 BOM', async () => {
    const root = tree();
    const bom = String.fromCodePoint(0xfeff);
    const result = await new LocalDirectory(root).write('out.txt', bom);
    expect(result).toEqual({ path: 'out.txt', bytes: 3, created: true });
    expect(root.files.get('out.txt')?.file.content).toBe(bom);
  });

  it('writes content with an embedded BOM', async () => {
    const root = tree();
    const bom = String.fromCodePoint(0xfeff);
    const result = await new LocalDirectory(root).write('out.txt', `a${bom}b`);
    expect(result.bytes).toBe(5);
    expect(root.files.get('out.txt')?.file.content).toBe(`a${bom}b`);
  });

  // 【補足】BOM の特別扱いがサロゲート検査をすり抜ける抜け道にならないことの確認。
  it('still refuses a lone surrogate hiding behind a leading BOM', async () => {
    const root = tree();
    const bom = String.fromCodePoint(0xfeff);
    const lone = String.fromCharCode(0xd800);
    await expect(
      new LocalDirectory(root).write('out.txt', `${bom}a${lone}`),
    ).rejects.toMatchObject({ code: 'invalid_path' });
    expect(root.files.has('out.txt')).toBe(false);
  });

  it('round-trips whitespace-padded names verbatim', async () => {
    const root = new FakeDir('root');
    root.withFile('notes.txt', 'A');
    root.withFile(' notes.txt', 'B');
    const dir = new LocalDirectory(root);
    // A trimmed resolver would return the wrong file's content here and let a
    // read-modify-write cycle clobber `notes.txt`.
    // trim して解決する実装だとここで別ファイルの内容を返し、「読む→直す→書く」で notes.txt を壊してしまう。
    expect((await dir.read(' notes.txt')).content).toBe('B');
    await dir.write(' notes.txt', 'B2');
    expect(root.files.get('notes.txt')?.file.content).toBe('A');
    expect(root.files.get(' notes.txt')?.file.content).toBe('B2');
  });

  it('creates intermediate directories', async () => {
    const root = tree();
    await new LocalDirectory(root).write('a/b/c.txt', 'deep');
    expect(root.dir('a/b').files.get('c.txt')?.file.content).toBe('deep');
  });

  it('refuses to write over the byte cap', async () => {
    const dir = new LocalDirectory(tree(), {
      ...DEFAULT_LOCAL_DIRECTORY_LIMITS,
      maxWriteBytes: 3,
    });
    await expect(dir.write('out.txt', 'too long')).rejects.toMatchObject({
      code: 'too_large',
    });
  });

  it('requires a content string', async () => {
    const dir = new LocalDirectory(tree());
    await expect(
      dir.write('out.txt', undefined as unknown as string),
    ).rejects.toMatchObject({ code: 'invalid_path' });
  });

  // 【補足】書き込み失敗時も close() が呼ばれること（finally 相当の後始末）。
  // 本物の createWritable は一時ファイルに書き、close で確定する方式なので、失敗時に元の内容は残る。
  it('closes the writer even when the write itself fails', async () => {
    const root = tree();
    const handle = (await root.getFileHandle('README.md')) as FakeFileHandle;
    let closed = false;
    handle.createWritable = async () => ({
      write: async () => {
        throw domError('QuotaExceededError', 'disk full');
      },
      close: async () => {
        closed = true;
      },
    });

    await expect(
      new LocalDirectory(root).write('README.md', 'nope'),
    ).rejects.toThrow(/disk full/);
    expect(closed).toBe(true);
    // The failed write must not have half-replaced the file's content.
    // 失敗した書き込みでファイル内容が中途半端に置き換わっていてはならない。
    expect(handle.file.content).toBe('# hello\nworld\n');
  });
});

describe('LocalDirectory.search', () => {
  it('finds literal matches with path and line numbers, descending into subdirs', async () => {
    const result = await new LocalDirectory(tree()).search('export');
    expect(result.hits.map((h) => `${h.path}:${h.line}`)).toEqual([
      'src/main.ts:2',
      'src/util/paths.ts:1',
    ]);
    expect(result.filesScanned).toBeGreaterThan(0);
    expect(result.truncated).toBe(false);
  });

  it('rejects a multi-line pattern instead of reporting a silent no-match', async () => {
    // Matching is per line, so this pattern could never hit; a definitive
    // "No match" would be a false negative the model acts on.
    // 照合は行単位なので、このパターンは絶対にヒットしない。断定的に「No match」と返すと、
    // モデルが偽陰性を前提に行動してしまう。
    await expect(
      new LocalDirectory(tree()).search('export default a;\nconst'),
    ).rejects.toMatchObject({ code: 'invalid_path' });
  });

  it('rejects a NUL-bearing pattern instead of reporting a silent no-match', async () => {
    // Every file containing NUL is skipped as binary, so such a pattern can
    // never hit either; same false-negative class as the multi-line guard.
    // NUL を含むファイルはすべてバイナリとしてスキップされるので、このパターンも決してヒットしない。
    // 複数行パターンの拒否と同じ「偽陰性」対策。
    await expect(
      new LocalDirectory(tree()).search('SQLite\u0000'),
    ).rejects.toMatchObject({ code: 'invalid_path' });
  });

  it('counts a failed getFile against the file budget', async () => {
    const root = new FakeDir('root');
    for (const name of ['a', 'b', 'c']) {
      root.files.set(name, {
        kind: 'file',
        name,
        getFile: async () => {
          throw domError('NotAllowedError', 'grant revoked mid-scan');
        },
        createWritable: async () => new FakeWriter(new FakeFile('')),
      } as unknown as FakeFileHandle);
    }
    // The attempt counts, not the success: a mid-scan revocation must stop at
    // the cap instead of paying a failing round trip per file.
    // 数えるのは成功ではなく試行回数。走査中に権限が取り消された場合、ファイルごとに失敗する
    // 往復を払い続けず、上限で止まらなければならない。
    const result = await new LocalDirectory(root).search('x', { maxFiles: 2 });
    expect(result.filesSkipped).toBe(2);
    expect(result.truncatedBy).toBe('files');
    expect(result.hits).toEqual([]);
  });

  it('bounds directory skeletons with their own budget', async () => {
    const root = new FakeDir('root');
    // A huge near-file-less tree must not hang this one tool call.
    // ファイルがほとんど無い巨大なディレクトリツリーで、1 回のツール呼び出しが固まってはならない。
    for (const name of ['d1', 'd2', 'd3']) {
      root.dirs.set(name, new FakeDir(name));
    }
    const dir = new LocalDirectory(root, {
      ...DEFAULT_LOCAL_DIRECTORY_LIMITS,
      maxSearchDirs: 2,
    });
    const result = await dir.search('x');
    expect(result.truncatedBy).toBe('directories');
    expect(result.dirsScanned).toBe(2);
    expect(result.hits).toEqual([]);
  });

  it('keeps the file budget for files: the dir cap must not consume it or hide hits', async () => {
    const root = new FakeDir('root');
    // Five subdirectories each holding one matching file: the directory
    // bound must not spend maxFiles, and the file budget must still cut in
    // at its own cap without hiding the hits it did reach.
    //
    // 日本語
    // 5 つのサブディレクトリにそれぞれ 1 つずつヒットするファイルがある。ディレクトリ数の上限が
    // maxFiles を消費してはならず、ファイル数の上限は自身の上限で打ち切りつつ、
    // そこまでに得たヒットは隠さず返さなければならない。
    for (const name of ['d1', 'd2', 'd3', 'd4', 'd5']) {
      root.dirs.set(name, new FakeDir(name).withFile('hit.txt', 'needle'));
    }
    const result = await new LocalDirectory(root).search('needle', {
      maxFiles: 4,
    });
    expect(result.hits).toHaveLength(4);
    expect(result.truncatedBy).toBe('files');
    expect(result.dirsScanned).toBe(5);
  });

  it('skips undecodable files in search instead of scanning mojibake', async () => {
    const root = new FakeDir('root');
    root.files.set(
      'latin1.txt',
      new FakeFileHandle(
        'latin1.txt',
        new FakeFile('', new Uint8Array([0x63, 0x61, 0x66, 0xe9])),
      ),
    );
    const result = await new LocalDirectory(root).search('café');
    expect(result.filesScanned).toBe(0);
    expect(result.filesSkipped).toBe(1);
    expect(result.hits).toEqual([]);
  });

  it('searches a subtree only', async () => {
    const result = await new LocalDirectory(tree()).search('export', {
      path: 'src/util',
    });
    expect(result.hits).toHaveLength(1);
    expect(result.hits[0]!.path).toBe('src/util/paths.ts');
  });

  // 【補足】パターンは正規表現ではなく固定文字列。'a.b' は 'axb' にマッチしない。
  it('treats the pattern literally, not as a regex', async () => {
    const dir = tree().withFile('re.txt', 'a.b and axb\n');
    const result = await new LocalDirectory(dir).search('a.b');
    expect(result.hits).toHaveLength(1);
    expect(result.hits[0]!.text).toContain('a.b');
  });

  it('skips binary files and counts them so the report is not silently short', async () => {
    const result = await new LocalDirectory(tree()).search('head');
    expect(result.hits).toEqual([]);
    expect(result.filesSkipped).toBe(1);
  });

  it('counts a file over the read cap as skipped', async () => {
    const dir = new LocalDirectory(tree(), {
      ...DEFAULT_LOCAL_DIRECTORY_LIMITS,
      maxReadBytes: 5,
    });
    const result = await dir.search('hello');
    // Every text file in the tree is over a 5-byte cap, so nothing was scanned
    // and the report must say so instead of claiming "no match".
    // ツリー内のテキストファイルはどれも 5 バイト上限を超えるので何も走査されていない。
    // 結果は「一致なし」と主張せず、そのこと（スキップ数）を伝えなければならない。
    expect(result.filesScanned).toBe(0);
    expect(result.filesSkipped).toBeGreaterThan(0);
    expect(result.truncated).toBe(false);
  });

  it('bounds the file budget by files examined, so binary-heavy trees cannot run away', async () => {
    const dir = new FakeDir('root')
      .withFile('a.bin', 'x\u0000x')
      .withFile('b.bin', 'y\u0000y')
      .withFile('c.bin', 'z\u0000z');
    const result = await new LocalDirectory(dir).search('x', { maxFiles: 2 });
    expect(result.truncatedBy).toBe('files');
    // Every examined file is accounted for exactly once, as scanned or skipped.
    // 調べたファイルはすべて、走査済みかスキップのどちらか一方としてちょうど 1 回数えられる。
    expect(result.filesScanned + result.filesSkipped).toBeLessThanOrEqual(2);
  });

  it('stops at the file budget and says which budget cut it off', async () => {
    const result = await new LocalDirectory(tree()).search('const', {
      maxFiles: 1,
    });
    expect(result.truncated).toBe(true);
    expect(result.truncatedBy).toBe('files');
    expect(result.filesScanned).toBeLessThanOrEqual(1);
  });

  it('stops at the hit budget', async () => {
    const dir = new LocalDirectory(tree(), {
      ...DEFAULT_LOCAL_DIRECTORY_LIMITS,
      maxSearchHits: 1,
    });
    const result = await dir.search('export');
    expect(result.hits).toHaveLength(1);
    expect(result.truncatedBy).toBe('hits');
  });

  // 【補足】minify された JS のような超長行は省略記号「…」付きで切り詰め、モデルのコンテキストを浪費しない。
  it('truncates a very long matching line instead of echoing all of it', async () => {
    const dir = tree().withFile('min.js', `needle${'x'.repeat(900)}`);
    const result = await new LocalDirectory(dir).search('needle');
    expect(result.hits[0]!.text.length).toBeLessThan(500);
    expect(result.hits[0]!.text.endsWith('…')).toBe(true);
  });

  it('rejects an empty pattern', async () => {
    await expect(new LocalDirectory(tree()).search('')).rejects.toThrowError(
      LocalDirectoryError,
    );
  });
});
