// 【補足】このファイルの役割: file-tools.ts（エージェントが QQ へファイル・画像・動画・音声を送るための
// MCP ツール群）の単体テスト。対象は 2 つ:
//  1. readOutboundFile(path, workspace, kind?): 送信するローカルファイルを安全に読み込む関数。
//     エージェント（LLM）が指定したパスを読むため、ワークスペース外のファイル（/etc/hosts や秘密鍵など）を
//     外部へ流出させない「パス境界」の検査が最重要。シンボリックリンク、ハードリンク、
//     チェック後のファイルすり替え（TOCTOU 競合: Time-Of-Check to Time-Of-Use）まで防御を確認する。
//  2. buildFileTools(deps): qq_send_file / qq_send_image / qq_send_video / qq_send_voice の 4 ツールを作る関数。
//     表示ファイル名の無害化（双方向制御文字などによる偽装の除去）、形式判定、エラー時の結果を確認する。
// 本番では QQChannel.ts が buildFileTools() を呼び、実際のアップロード（sendMedia）を担当する。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  constants,
  linkSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  QQ_OUTBOUND_FILE_MAX_BYTES,
  QQ_OUTBOUND_IMAGE_MAX_BYTES,
  QQ_OUTBOUND_VIDEO_MAX_BYTES,
  QQ_OUTBOUND_VOICE_MAX_BYTES,
  buildFileTools,
  readOutboundFile,
  type QQFileToolDeps,
  type QQMediaKind,
} from './file-tools.js';

// A real file outside both the session workspace and the system temporary
// directory. It must exist on the platform running these tests — the macOS and
// Windows lanes would otherwise fail on a missing path before the boundary
// check gets a chance to refuse it.
// 日本語
// セッションのワークスペースにもシステムの一時ディレクトリにも属さない実在のファイル。
// テストを実行するプラットフォーム上に実在しなければならない — そうでないと macOS や Windows の
// CI レーンで、境界チェックが拒否する前に「パスが存在しない」ことで失敗してしまう。
const OUTSIDE_PATH =
  process.platform === 'win32' ? 'C:\\Windows\\win.ini' : '/etc/hosts';

// Two guards are only observable through the descriptor the module opens, so
// node:fs is partially mocked: the wrappers delegate to the real functions
// unless a test replaces them.
// 日本語
// 2 つのガードは、モジュールがオープンしたファイルディスクリプタ（descriptor）を通してしか観測できない。
// そのため node:fs を部分的にモック化する: 各ラッパーは、テストが差し替えない限り本物の関数へ委譲する。
// 【補足】fsHooks には本物の関数（real*）と差し替え用のモック関数を両方保持する。beforeEach で毎回
// 「モック = 本物を呼ぶだけ」に戻し、各テストは必要な関数だけ一時的に挙動を変える。
// `undefined as typeof import('node:fs').openSync | undefined` は「初期値は undefined、後で本物を入れる」型指定。
const fsHooks = vi.hoisted(() => ({
  realOpenSync: undefined as typeof import('node:fs').openSync | undefined,
  realFstatSync: undefined as typeof import('node:fs').fstatSync | undefined,
  realLstatSync: undefined as typeof import('node:fs').lstatSync | undefined,
  realReadlinkSync: undefined as
    | typeof import('node:fs').readlinkSync
    | undefined,
  realExistsSync: undefined as typeof import('node:fs').existsSync | undefined,
  realConstants: undefined as typeof import('node:fs').constants | undefined,
  constants: undefined as typeof import('node:fs').constants | undefined,
  openSync: vi.fn(),
  fstatSync: vi.fn(),
  lstatSync: vi.fn(),
  readlinkSync: vi.fn(),
  existsSync: vi.fn(),
}));

// 【補足】node:fs のモック。本物を取り込んで real* に保存し、openSync / fstatSync / lstatSync /
// readlinkSync / existsSync と constants だけを差し替え可能なものに置き換える。
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  fsHooks.realOpenSync = actual.openSync;
  fsHooks.realFstatSync = actual.fstatSync;
  fsHooks.realLstatSync = actual.lstatSync;
  fsHooks.realReadlinkSync = actual.readlinkSync;
  fsHooks.realExistsSync = actual.existsSync;
  fsHooks.realConstants = actual.constants;
  fsHooks.constants = actual.constants;
  // `constants` is read at call time through the proxy, so a test can present
  // the flag set of a platform without `O_NOFOLLOW`.
  // 日本語
  // `constants` はプロキシ経由で呼び出し時に読まれるので、テストは `O_NOFOLLOW` を持たない
  // プラットフォームのフラグ一式を見せかけることができる。
  // 【補足】Proxy は JavaScript の組み込み機能で、プロパティアクセスを横取りできる（Java の動的プロキシに近い）。
  // ここでは constants.X を読むたびに fsHooks.constants の現在値を返すので、テスト中に中身を入れ替えられる。
  const constantsProxy = new Proxy({} as typeof actual.constants, {
    get: (_target, property) =>
      (fsHooks.constants as unknown as Record<PropertyKey, unknown>)[
        property
      ] as never,
  });
  return {
    ...actual,
    constants: constantsProxy,
    openSync: fsHooks.openSync,
    fstatSync: fsHooks.fstatSync,
    lstatSync: fsHooks.lstatSync,
    readlinkSync: fsHooks.readlinkSync,
    existsSync: fsHooks.existsSync,
  };
});

// The reported temporary directory is a mockable seam too: one containment case
// needs a workspace that is outside the process's real temporary directory.
// 日本語
// 報告される一時ディレクトリ（os.tmpdir()）も差し替え可能な継ぎ目（seam）にしている: ある包含判定のケースでは、
// プロセスの本物の一時ディレクトリの外にあるワークスペースが必要になるため。
const osHooks = vi.hoisted(() => ({
  realTmpdir: undefined as typeof import('node:os').tmpdir | undefined,
  tmpdir: vi.fn(),
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  osHooks.realTmpdir = actual.tmpdir;
  return { ...actual, tmpdir: osHooks.tmpdir };
});

// 【補足】全テスト共通の前処理。各モックの履歴と挙動をリセットし、本物の関数を呼ぶ状態に戻す。
// これをしないと、あるテストで差し替えた挙動（mockImplementation）が次のテストへ漏れる。
beforeEach(() => {
  fsHooks.openSync.mockReset();
  fsHooks.openSync.mockImplementation(fsHooks.realOpenSync as never);
  fsHooks.fstatSync.mockReset();
  fsHooks.fstatSync.mockImplementation(fsHooks.realFstatSync as never);
  fsHooks.lstatSync.mockReset();
  fsHooks.lstatSync.mockImplementation(fsHooks.realLstatSync as never);
  fsHooks.readlinkSync.mockReset();
  fsHooks.readlinkSync.mockImplementation(fsHooks.realReadlinkSync as never);
  fsHooks.existsSync.mockReset();
  fsHooks.existsSync.mockImplementation(fsHooks.realExistsSync as never);
  fsHooks.constants = fsHooks.realConstants;
  osHooks.tmpdir.mockReset();
  osHooks.tmpdir.mockImplementation(osHooks.realTmpdir as never);
});

// 【補足】readOutboundFile のテスト群。各テストで一時ディレクトリ（root）を作り、その中に
// workspace ディレクトリを用意する。許可されるのは「ワークスペース内」と「システム一時ディレクトリ内」の 2 つのルート。
describe('readOutboundFile', () => {
  let root: string;
  let workspace: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'qq-file-tools-'));
    workspace = join(root, 'workspace');
    mkdirSync(workspace);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  // 【補足】正常系: ワークスペース内のファイルを読め、ファイル名も返ることを確認する。
  it('reads a file inside the session workspace', () => {
    const path = join(workspace, 'report.txt');
    writeFileSync(path, 'hello');

    const file = readOutboundFile(path, workspace);

    expect(file.bytes.toString()).toBe('hello');
    expect(file.fileName).toBe('report.txt');
  });

  // 【補足】ワークスペース外でも、システム一時ディレクトリ内なら読めることを確認する
  // （エージェントが一時ファイルに生成した画像などを送れるようにするため）。
  it('reads a file under the system temporary directory', () => {
    const path = join(root, 'outside-workspace.txt');
    writeFileSync(path, 'tmp');

    // root is a mkdtemp under tmpdir(), so it is inside the second root.
    // 日本語: root は tmpdir() 配下に mkdtemp で作ったものなので、2 つ目のルート（一時ディレクトリ）の内側にある。
    const file = readOutboundFile(path, workspace);

    expect(file.bytes.toString()).toBe('tmp');
  });

  // 【補足】相対パスは拒否する（カレントディレクトリ次第で解釈が変わるため）。
  it('rejects a relative path', () => {
    expect(() => readOutboundFile('report.txt', workspace)).toThrow(
      /must be absolute/,
    );
  });

  // 【補足】ワークスペースにも一時ディレクトリにも属さないパスは拒否する（情報漏えい防止の基本ケース）。
  it('rejects a path outside the workspace and the temporary directory', () => {
    expect(() => readOutboundFile(OUTSIDE_PATH, workspace)).toThrow(
      /outside the session workspace/,
    );
  });

  // 【補足】ワークスペース内に置かれた、外部を指すシンボリックリンクは拒否する。
  it('rejects a symlink that escapes the workspace', () => {
    const link = join(workspace, 'escape.txt');
    symlinkSync(OUTSIDE_PATH, link);

    // realpath resolves the link before the root check, so the escape is caught
    // even though the link itself sits inside the workspace.
    // 日本語
    // realpath はルートの確認より前にリンクを解決するので、リンク自体がワークスペース内にあっても
    // 外への脱出は検出される。
    expect(() => readOutboundFile(link, workspace)).toThrow(
      /outside the session workspace/,
    );
  });

  // 【補足】ディレクトリ・空ファイル・存在しないファイルはそれぞれ専用のエラーメッセージで拒否する。
  it('rejects a directory', () => {
    expect(() => readOutboundFile(workspace, workspace)).toThrow(
      /not a regular file/,
    );
  });

  it('rejects an empty file', () => {
    const path = join(workspace, 'empty.txt');
    writeFileSync(path, '');

    expect(() => readOutboundFile(path, workspace)).toThrow(/is empty/);
  });

  it('rejects a missing file', () => {
    expect(() =>
      readOutboundFile(join(workspace, 'nope.txt'), workspace),
    ).toThrow(/does not exist/);
  });

  // 【補足】ハードリンクが 2 つ以上あるファイルは拒否する。
  it('rejects a file with more than one hard link', () => {
    const outside = join(root, 'outside.txt');
    writeFileSync(outside, 'linked bytes');
    const link = join(workspace, 'leak.txt');
    linkSync(outside, link);

    // A hard link has no target for realpath to resolve, so the path check
    // alone would read the linked contents; the link count is the guard.
    // 日本語
    // ハードリンクには realpath で解決できるリンク先が無いので、パスの確認だけではリンク先の内容を
    // 読めてしまう。リンク数（nlink）がガードになる。
    // 【補足】ハードリンクは同じファイル実体への別名なので、ワークスペース内の名前から外のファイルの中身を読めてしまう。
    expect(() => readOutboundFile(link, workspace)).toThrow(
      /more than one hard link/,
    );
  });

  // The post-open re-check reads the kernel-recorded descriptor path through
  // procfs; macOS and Windows take the documented pre-open-only path.
  // 日本語
  // オープン後の再確認は、カーネルが記録したディスクリプタのパスを procfs（/proc/self/fd）経由で読む。
  // macOS と Windows は、文書化された「オープン前の確認のみ」の経路を通る。
  // 【補足】itLinux は Linux でだけ実行し、他の OS ではスキップする it。
  const itLinux = process.platform === 'linux' ? it : it.skip;

  // 【補足】ファイルを開いた後、/proc/self/fd/<fd> が指す実際のパスがルート外なら拒否することを確認する。
  itLinux('refuses a descriptor that procfs reports outside the roots', () => {
    const path = join(workspace, 'report.txt');
    writeFileSync(path, 'hello');
    // Simulate a directory component swapped between realpath() and open(): the
    // descriptor points outside, and the outside file is unlinked before the
    // guard runs, so realpath() on the descriptor throws ENOENT and would skip
    // the check. The path the kernel recorded still names the outside file.
    // 日本語
    // realpath() と open() の間にディレクトリの要素がすり替えられた状況を模擬する: ディスクリプタは外を指し、
    // ガードが動く前に外のファイルが unlink（削除）されるので、ディスクリプタに対する realpath() は ENOENT を投げ、
    // 確認を素通りしてしまう。それでもカーネルが記録したパスは外のファイルを指している。
    // 【補足】削除されたファイルの場合、カーネルはリンク先の末尾に " (deleted)" を付けて返す。
    fsHooks.readlinkSync.mockImplementationOnce(
      () => `${OUTSIDE_PATH} (deleted)`,
    );

    expect(() => readOutboundFile(path, workspace)).toThrow(
      /outside the session workspace/,
    );
  });

  // 【補足】名前の末尾が文字どおり " (deleted)" のファイルを、削除済みマーカーと誤解しないことを確認する。
  itLinux('refuses a sibling whose literal name is the deletion marker', () => {
    const path = join(workspace, 'report.txt');
    writeFileSync(path, 'hello');
    // A real file may carry the literal name `<workspace> (deleted)` beside the
    // workspace, and the kernel appends the same text to an unlinked file's
    // link. Trimming the suffix would collapse this path onto the workspace root
    // and pass the equality arm, so the recorded path is compared as it is. The
    // temporary directory is pointed elsewhere so that sibling is outside both
    // allowed roots, as it is for a workspace outside the system temp dir.
    // 日本語
    // 実在のファイルが、ワークスペースの隣に `<workspace> (deleted)` という文字どおりの名前を持つことがあり得る。
    // またカーネルは unlink されたファイルのリンクに同じ文字列を付け足す。この接尾辞を取り除くと、このパスが
    // ワークスペースのルートそのものに潰れて等価判定を通ってしまうので、記録されたパスはそのまま比較する。
    // 一時ディレクトリは別の場所に向けて、その隣のファイルが許可された両ルートの外になるようにしている
    // （システムの一時ディレクトリ外にあるワークスペースの場合と同じ状況）。
    osHooks.tmpdir.mockReturnValue(join(root, 'elsewhere'));
    fsHooks.readlinkSync.mockImplementationOnce(() => `${workspace} (deleted)`);

    expect(() => readOutboundFile(path, workspace)).toThrow(
      /outside the session workspace/,
    );
  });

  // 【補足】procfs はあるのにディスクリプタのリンクが読めない場合は、安全側に倒して拒否（fail closed）することを確認する。
  itLinux(
    'fails closed when procfs exists but the descriptor link is gone',
    () => {
      const path = join(workspace, 'report.txt');
      writeFileSync(path, 'hello');
      fsHooks.readlinkSync.mockImplementationOnce(() => {
        throw Object.assign(new Error('ENOENT: no such file or directory'), {
          code: 'ENOENT',
        });
      });

      expect(() => readOutboundFile(path, workspace)).toThrow(
        /could not be identified after opening/,
      );
    },
  );

  // 【補足】procfs が無い環境（macOS / Windows を模擬）では、正当なファイルを誤って拒否しないことを確認する。
  itLinux('keeps a legitimate read where procfs is absent', () => {
    const path = join(workspace, 'report.txt');
    writeFileSync(path, 'hello');
    // macOS and Windows expose no `/proc/self/fd`; the same code runs there in
    // the nightly lanes. The descriptor path is unavailable there, so the
    // post-open re-resolution runs instead and must not refuse a file that
    // still resolves inside the roots.
    // 日本語
    // macOS と Windows には `/proc/self/fd` が無く、同じコードがナイトリーの CI レーンでそこで動く。
    // そこではディスクリプタのパスが得られないので、代わりにオープン後のパス再解決が行われ、
    // まだルート内に解決されるファイルを拒否してはならない。
    fsHooks.existsSync.mockImplementation(
      ((p: string) => p !== '/proc/self/fd') as never,
    );
    fsHooks.readlinkSync.mockImplementationOnce(() => {
      throw Object.assign(new Error('ENOENT: no such file or directory'), {
        code: 'ENOENT',
      });
    });

    expect(readOutboundFile(path, workspace).bytes.toString()).toBe('hello');
  });

  // 【補足】procfs が無い環境で、open() の直後にシンボリックリンクの向き先が外へ差し替えられた場合、
  // オープン後の再解決で検出して拒否することを確認する。openSync のモック内で
  // 「本物で開いた直後にリンクを付け替える」ことで競合を再現している。
  it('re-resolves the requested path after a procfs-less open', () => {
    const inner = join(workspace, 'report.txt');
    const outside = join(root, 'outside.txt');
    writeFileSync(inner, 'hello');
    writeFileSync(outside, 'outside');
    const link = join(workspace, 'link.txt');
    symlinkSync(inner, link);
    // The temporary directory is pointed elsewhere so the outside file is
    // outside both allowed roots, as it is for a workspace outside the system
    // temp dir.
    // 日本語
    // 一時ディレクトリは別の場所に向けて、外のファイルが許可された両ルートの外になるようにしている
    // （システムの一時ディレクトリ外にあるワークスペースの場合と同じ状況）。
    osHooks.tmpdir.mockReturnValue(join(root, 'elsewhere'));
    fsHooks.existsSync.mockImplementation(
      ((p: string) => p !== '/proc/self/fd') as never,
    );
    fsHooks.readlinkSync.mockImplementation(() => {
      throw Object.assign(new Error('ENOENT: no such file or directory'), {
        code: 'ENOENT',
      });
    });
    const realOpen = fsHooks.realOpenSync!;
    fsHooks.openSync.mockImplementation(((p: string, flags: number) => {
      const fd = realOpen(p, flags);
      // The requested name resolved inside before the open and points outside
      // now; without procfs only the post-open re-resolution can see it.
      // 日本語
      // 要求された名前はオープン前には内側に解決されたが、今は外を指している。procfs が無いと、
      // それを見つけられるのはオープン後の再解決だけである。
      rmSync(link);
      symlinkSync(outside, link);
      return fd;
    }) as never);

    expect(() => readOutboundFile(link, workspace)).toThrow(
      /outside the session workspace/,
    );
  });

  // Windows has neither constant (`fs.constants.O_NOFOLLOW`/`O_NONBLOCK` are
  // `undefined` there), so `flags & undefined` is 0 and the assertion can never
  // hold; the suite is red on the Windows lane if it runs. Same skip pattern as
  // backgroundShellRegistry.test.ts.
  // 日本語
  // Windows にはどちらの定数も無い（`fs.constants.O_NOFOLLOW`/`O_NONBLOCK` が undefined）ので、
  // `flags & undefined` は 0 になり、アサーションが成り立つことはない。実行すると Windows レーンで
  // スイートが失敗する。backgroundShellRegistry.test.ts と同じスキップの書き方。
  // 【補足】O_NOFOLLOW: 最後のパス要素がシンボリックリンクなら open を失敗させるフラグ。
  // O_NONBLOCK: FIFO（名前付きパイプ）などを開いたときに読み込みで固まらないようにするフラグ。
  const itPosixOpenFlags =
    constants.O_NOFOLLOW === undefined || constants.O_NONBLOCK === undefined
      ? it.skip
      : it;

  /** Run with the flag set of a platform that has no `O_NOFOLLOW`. （`O_NOFOLLOW` を持たないプラットフォームのフラグ一式で実行する。） */
  // 【補足】一時的に O_NOFOLLOW / O_NONBLOCK が無いプラットフォームのふりをして run() を実行し、
  // 終わったら（例外時も finally で）元の constants に戻すヘルパー。<T> はジェネリクスで、run の戻り値の型をそのまま返す。
  const withoutNoFollowFlags = <T>(run: () => T): T => {
    const previous = fsHooks.constants;
    fsHooks.constants = {
      ...(fsHooks.realConstants as unknown as Record<string, unknown>),
      O_NOFOLLOW: undefined,
      O_NONBLOCK: undefined,
    } as unknown as typeof import('node:fs').constants;
    try {
      return run();
    } finally {
      fsHooks.constants = previous;
    }
  };

  // 【補足】O_NOFOLLOW が無い環境では、lstat（開く前）と fstat（開いた後）のデバイス番号・inode 番号を比べて
  // 「チェックしたファイルと開いたファイルが同一か」を証明する。異なれば拒否することを確認する。
  it('proves the opened identity where O_NOFOLLOW is unavailable', () => {
    const path = join(workspace, 'report.txt');
    const other = join(workspace, 'other.txt');
    writeFileSync(path, 'hello');
    writeFileSync(other, 'other');
    // The open lands on a different file than the pre-open lstat saw, as it
    // would on a platform whose open cannot refuse a swapped symlink.
    // 日本語
    // オープンは、オープン前の lstat が見たのとは別のファイルに当たる。open がすり替えられたシンボリックリンクを
    // 拒否できないプラットフォームで起きるのと同じ状況。
    const realOpen = fsHooks.realOpenSync!;
    fsHooks.openSync.mockImplementation(((p: string, flags: number) =>
      realOpen(other, flags)) as never);

    expect(() =>
      withoutNoFollowFlags(() => readOutboundFile(path, workspace)),
    ).toThrow(/changed between the check and the open/);
  });

  // 【補足】O_NOFOLLOW が無い環境で、オープン前の lstat がシンボリックリンクを示したら拒否することを確認する。
  // `1n` は BigInt（任意精度整数）のリテラル。dev/ino は bigint で比較される。
  it('refuses a symlink resurfacing where O_NOFOLLOW is unavailable', () => {
    const path = join(workspace, 'report.txt');
    writeFileSync(path, 'hello');
    fsHooks.lstatSync.mockImplementationOnce((() => ({
      isSymbolicLink: () => true,
      dev: 1n,
      ino: 1n,
    })) as never);

    expect(() =>
      withoutNoFollowFlags(() => readOutboundFile(path, workspace)),
    ).toThrow(/replaced by a symlink/);
  });

  // 【補足】inode 番号が 0 などで同一性を証明できないファイルシステムでは、安全側に倒して拒否することを確認する。
  it('refuses an unprovable identity where O_NOFOLLOW is unavailable', () => {
    const path = join(workspace, 'report.txt');
    writeFileSync(path, 'hello');
    fsHooks.lstatSync.mockImplementationOnce((() => ({
      isSymbolicLink: () => false,
      dev: 1n,
      ino: 0n,
    })) as never);

    expect(() =>
      withoutNoFollowFlags(() => readOutboundFile(path, workspace)),
    ).toThrow(/identity cannot be verified/);
  });

  // 【補足】POSIX 環境では open に O_NOFOLLOW と O_NONBLOCK の両フラグを付けていることを、ビット演算で確認する。
  itPosixOpenFlags('opens with O_NOFOLLOW and O_NONBLOCK', () => {
    const path = join(workspace, 'report.txt');
    writeFileSync(path, 'hello');

    readOutboundFile(path, workspace);

    expect(fsHooks.openSync).toHaveBeenCalledTimes(1);
    const flags = fsHooks.openSync.mock.calls[0]![1] as number;
    expect(flags & constants.O_NOFOLLOW).toBe(constants.O_NOFOLLOW);
    expect(flags & constants.O_NONBLOCK).toBe(constants.O_NONBLOCK);
  });

  // 【補足】フラグはあるが procfs が無い環境（macOS）では、O_NOFOLLOW を付けた上で同一性の証明も行うことを確認する。
  itPosixOpenFlags(
    'proves the opened identity where the flag exists but procfs does not',
    () => {
      const path = join(workspace, 'report.txt');
      writeFileSync(path, 'hello');
      // macOS presents the flag set of the test above but exposes no
      // `/proc/self/fd`, so the fast path is unsound there: the identity proof
      // must run, and the open must still carry `O_NOFOLLOW`.
      // 日本語
      // macOS は上のテストと同じフラグ一式を持つが `/proc/self/fd` を提供しないので、そこでは高速経路は
      // 健全ではない: 同一性の証明を実行しなければならず、かつオープンには `O_NOFOLLOW` を付け続ける必要がある。
      fsHooks.existsSync.mockImplementation(
        ((p: string) => p !== '/proc/self/fd') as never,
      );
      // The identity probe asks with `bigint`; the plain `fstat` calls that
      // follow stay real, so only the probe sees the mismatch.
      // 日本語
      // 同一性の確認（probe）は `bigint` オプション付きで問い合わせる。その後に続く通常の `fstat` 呼び出しは
      // 本物のままにしてあるので、不一致が見えるのは確認処理だけである。
      fsHooks.fstatSync.mockImplementationOnce(((
        fd: number,
        options?: unknown,
      ) => {
        if (!options) return fsHooks.realFstatSync!(fd);
        const stat = fsHooks.realFstatSync!(fd, { bigint: true });
        return {
          ...stat,
          isFile: () => stat.isFile(),
          dev: stat.dev + 1n,
          ino: stat.ino + 1n,
        };
      }) as never);

      expect(() => readOutboundFile(path, workspace)).toThrow(
        /changed between the check and the open/,
      );
      const flags = fsHooks.openSync.mock.calls[0]![1] as number;
      expect(flags & constants.O_NOFOLLOW).toBe(constants.O_NOFOLLOW);
    },
  );

  // 【補足】読み込み前後の 2 回の fstat でサイズや更新時刻（mtime）が変わっていたら、
  // 読み込み中に書き換えられたとして拒否することを確認する（中途半端な内容を送らないため）。
  it('reports a file rewritten between the two stat calls', () => {
    const path = join(workspace, 'report.txt');
    writeFileSync(path, 'hello');
    const real = fsHooks.realFstatSync!;
    fsHooks.fstatSync
      .mockImplementationOnce(real as never)
      .mockImplementationOnce(((fd: number) => {
        const stat = real(fd);
        return { ...stat, mtimeMs: stat.mtimeMs + 1 };
      }) as never);

    expect(() => readOutboundFile(path, workspace)).toThrow(
      /changed while it was being read/,
    );
  });

  // 【補足】汎用ファイルのサイズ上限（20 MiB）を 1 バイトでも超えたら拒否し、ちょうど上限なら受け入れる境界値テスト。
  it('rejects a file above the size cap', () => {
    const path = join(workspace, 'big.bin');
    writeFileSync(path, Buffer.alloc(QQ_OUTBOUND_FILE_MAX_BYTES + 1));

    expect(() => readOutboundFile(path, workspace)).toThrow(
      /larger than 20 MiB/,
    );
  });

  it('accepts a file at exactly the size cap', () => {
    const path = join(workspace, 'cap.bin');
    writeFileSync(path, Buffer.alloc(QQ_OUTBOUND_FILE_MAX_BYTES));

    expect(readOutboundFile(path, workspace).bytes.length).toBe(
      QQ_OUTBOUND_FILE_MAX_BYTES,
    );
  });

  // 【補足】ワークスペースが不明（undefined）でも、一時ディレクトリ内のファイルは読めることを確認する。
  it('still allows the temporary directory when the workspace is unknown', () => {
    const path = join(root, 'no-workspace.txt');
    writeFileSync(path, 'x');

    expect(readOutboundFile(path, undefined).bytes.toString()).toBe('x');
  });
});

// 【補足】buildFileTools（エージェントへ公開する 4 つの送信ツール）のテスト群。
describe('buildFileTools', () => {
  let root: string;
  let workspace: string;

  // 【補足】sendMedia に渡された送信内容の記録用の型。
  interface Sent {
    sessionId: string;
    chatId: string;
    kind: QQMediaKind;
    fileName: string;
    bytes: Buffer;
  }

  // 【補足】テスト用の組み立てヘルパー。依存（QQFileToolDeps）の既定値:
  //  - resolveChat: セッションに紐づくチャットは 'CHAT'
  //  - sessionCwd: セッションの作業ディレクトリは workspace
  //  - sendMedia: 実際には送らず sent 配列に記録し、result を返す
  //  - log: logs 配列に記録
  // overrides で一部を差し替えられる。Partial<T> は「T の全プロパティを任意にした型」。
  // call は先頭のツール（qq_send_file）を、callTool は名前指定のツールを呼ぶ。
  function harness(
    overrides: Partial<QQFileToolDeps> = {},
    result: { ok: true } | { ok: false; message: string } = { ok: true },
  ) {
    const sent: Sent[] = [];
    const logs: string[] = [];
    const deps: QQFileToolDeps = {
      resolveChat: () => ({ chatId: 'CHAT' }),
      sessionCwd: () => workspace,
      sendMedia: async (input) => {
        sent.push(input);
        return result;
      },
      log: (message) => logs.push(message),
      ...overrides,
    };
    const tools = buildFileTools(deps);
    const tool = tools[0]!;
    const byName = (name: string) => {
      const found = tools.find((entry) => entry.name === name);
      if (!found) throw new Error(`${name} was not registered`);
      return found;
    };
    const call = (args: Record<string, unknown>, sessionId = 'S1') =>
      tool.handler(args, { sessionId });
    const callTool = (
      name: string,
      args: Record<string, unknown>,
      sessionId = 'S1',
    ) => byName(name).handler(args, { sessionId });
    return { tool, tools, call, callTool, sent, logs };
  }

  // 【補足】ツールの戻り値は文字列か { text, isError } オブジェクトのどちらかなので、テキストを取り出すヘルパー。
  function textOf(value: unknown): string {
    return typeof value === 'string' ? value : (value as { text: string }).text;
  }

  // 【補足】ツールの戻り値がエラー結果（isError: true）かどうかを判定するヘルパー。
  function isError(value: unknown): boolean {
    return (
      typeof value === 'object' &&
      value !== null &&
      (value as { isError?: boolean }).isError === true
    );
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'qq-file-tool-'));
    workspace = join(root, 'workspace');
    mkdirSync(workspace);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  // 【補足】4 つのツールが決まった名前・順序で登録され、すべて path が必須で、表示名 file_name を
  // 受け付けるのは qq_send_file だけであることを確認する（inputSchema は LLM に見せる JSON Schema）。
  it('exposes the four media tools, with file_name only on qq_send_file', () => {
    const { tools } = harness();

    expect(tools.map((entry) => entry.name)).toEqual([
      'qq_send_file',
      'qq_send_image',
      'qq_send_video',
      'qq_send_voice',
    ]);
    for (const entry of tools) {
      expect(entry.inputSchema['required']).toEqual(['path']);
    }
    expect(tools[0]!.inputSchema['properties']).toHaveProperty('file_name');
    for (const entry of tools.slice(1)) {
      expect(entry.inputSchema['properties']).not.toHaveProperty('file_name');
    }
  });

  // 【補足】正常系: ファイルの中身と元のファイル名で sendMedia が呼ばれ、成功メッセージが返ることを確認する。
  it('sends the file bytes with its own name', async () => {
    const path = join(workspace, 'report.txt');
    writeFileSync(path, 'payload');
    const { call, sent } = harness();

    const result = await call({ path });

    expect(isError(result)).toBe(false);
    expect(textOf(result)).toBe('File sent (report.txt).');
    expect(sent).toHaveLength(1);
    expect(sent[0]!.chatId).toBe('CHAT');
    expect(sent[0]!.kind).toBe('file');
    expect(sent[0]!.fileName).toBe('report.txt');
    expect(sent[0]!.bytes.toString()).toBe('payload');
  });

  // 【補足】表示名にパス区切り '/' を含めても取り除かれる（パス操作のような名前にならない）ことを確認する。
  it('uses a sanitized display name when one is given', async () => {
    const path = join(workspace, 'report.txt');
    writeFileSync(path, 'payload');
    const { call, sent } = harness();

    await call({ path, file_name: '../evil/name.txt' });

    expect(sent[0]!.fileName).toBe('..evilname.txt');
    expect(sent[0]!.fileName).not.toContain('/');
  });

  // 【補足】表示名の長さ制限（100 文字）を UTF-16 単位ではなくコードポイント（文字）単位で切ることを確認する。
  // 絵文字 😀 は UTF-16 で 2 単位（サロゲートペア）なので、単位で切ると壊れた半端な文字が残る。
  it('truncates a display name by code point, not by UTF-16 unit', async () => {
    const path = join(workspace, 'report.txt');
    writeFileSync(path, 'payload');
    const { call, sent } = harness();

    await call({ path, file_name: `${'a'.repeat(100)}😀` });

    expect(sent[0]!.fileName).toBe('a'.repeat(100));
    expect([...sent[0]!.fileName]).toHaveLength(100);
    // A UTF-16 slice would leave a lone high surrogate at the end.
    // 日本語: UTF-16 単位で切ると、末尾に単独の上位サロゲート（high surrogate）が残ってしまう。
    expect(sent[0]!.fileName).not.toMatch(/[\uD800-\uDBFF]$/);
  });

  // 【補足】双方向（bidi）制御文字を除去することを確認する。U+202E（RLO）は以降の文字を右から左に表示させるため、
  // 'invoice‮gnp.exe' は画面上で 'invoiceexe.png' のように見え、実行ファイルを画像に偽装できてしまう。
  it('strips bidi overrides from a display name', async () => {
    const path = join(workspace, 'report.txt');
    writeFileSync(path, 'payload');
    const { call, sent } = harness();

    await call({ path, file_name: 'invoice\u202Egnp.exe\u200F' });

    expect(sent[0]!.fileName).toBe('invoicegnp.exe');
  });

  // 【補足】Unicode の Bidi_Control プロパティに属する全文字が除去されることを 1 文字ずつ確認する。
  it('strips every Unicode bidi control, not just enumerated ranges', async () => {
    const path = join(workspace, 'report.txt');
    writeFileSync(path, 'payload');
    const { call, sent } = harness();
    // The full Bidi_Control property: an enumerated range list missed U+061C.
    // 日本語: Bidi_Control プロパティの全体。範囲を列挙したリストでは U+061C を取りこぼしていた。
    const bidiControls = [
      0x061c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066,
      0x2067, 0x2068, 0x2069,
    ];

    for (const code of bidiControls) {
      await call({
        path,
        file_name: `invoice${String.fromCodePoint(code)}gnp.exe`,
      });
    }

    expect(sent.map((entry) => entry.fileName)).toEqual(
      bidiControls.map(() => 'invoicegnp.exe'),
    );
  });

  // 【補足】C1 制御文字（U+0080〜U+009F）と行区切り・段落区切り（U+2028 / U+2029）も除去することを確認する。
  it('strips C1 controls and the line and paragraph separators', async () => {
    const path = join(workspace, 'report.txt');
    writeFileSync(path, 'payload');
    const { call, sent } = harness();

    await call({ path, file_name: 'a\u0085b\u009fc\u2028d\u2029e.txt' });

    expect(sent[0]!.fileName).toBe('abcde.txt');
  });

  // 【補足】表示名が無害化で空になった場合、無害化したファイル本来の名前（basename）にフォールバックすることを確認する。
  it('falls back to the sanitized basename when the display name sanitizes away', async () => {
    const path = join(workspace, 'invoice\u202Egnp.exe');
    writeFileSync(path, 'payload');
    const { call, sent } = harness();

    await call({ path, file_name: '\u200E\u202E' });

    expect(sent[0]!.fileName).toBe('invoicegnp.exe');
  });

  // 【補足】ファイル本来の名前まで空になる場合は、固定の 'file' を使うことを確認する。
  it('uses a fixed placeholder when every character of the name is stripped', async () => {
    const path = join(workspace, '\u200E\u202E');
    writeFileSync(path, 'payload');
    const { call, sent } = harness();

    const result = await call({ path });

    expect(sent[0]!.fileName).toBe('file');
    expect(textOf(result)).toBe('File sent (file).');
  });

  // 【補足】ゼロ幅スペースやソフトハイフンなど、見えない書式文字を除去することを確認する。
  it('strips invisible format characters from a display name', async () => {
    const path = join(workspace, 'report.txt');
    writeFileSync(path, 'payload');
    const { call, sent } = harness();

    await call({
      path,
      file_name: 'invoice\u200B\u200C\u200D\u2060\u00ADgnp.exe',
    });

    expect(sent[0]!.fileName).toBe('invoicegnp.exe');
  });

  // 【補足】ハングルの埋め字（U+115F, U+3164 等）や点字の空白（U+2800）など、空白として描画される文字だけの名前は
  // 空とみなし、本来の名前にフォールバックすることを確認する。
  it('treats a name of invisible or blank-rendering characters as empty', async () => {
    const path = join(workspace, 'invoice\u202Egnp.exe');
    writeFileSync(path, 'payload');
    const { call, sent } = harness();
    const blankCodePoints = [0x200b, 0x2800, 0x115f, 0x3164, 0xffa0];

    for (const code of blankCodePoints) {
      await call({ path, file_name: String.fromCodePoint(code) });
    }

    expect(sent.map((entry) => entry.fileName)).toEqual(
      blankCodePoints.map(() => 'invoicegnp.exe'),
    );
  });

  // 【補足】表示名を指定しない場合も、ディスク上のファイル名を同じく無害化することを確認する。
  it('sanitizes the on-disk basename when no display name is given', async () => {
    // The default path reaches the platform card and the tool result verbatim,
    // so an on-disk name carrying a bidi override spoofs the card exactly as an
    // explicit file_name would.
    // 日本語
    // 既定の経路では名前がそのままプラットフォームのカード表示とツール結果に届くので、bidi 上書き文字を含む
    // ディスク上の名前は、明示的な file_name と全く同じようにカードを偽装できてしまう。
    const path = join(workspace, 'invoice\u202Egnp.exe');
    writeFileSync(path, 'payload');
    const { call, sent } = harness();

    const result = await call({ path });

    expect(sent[0]!.fileName).toBe('invoicegnp.exe');
    expect(textOf(result)).toBe('File sent (invoicegnp.exe).');
  });

  // 【補足】画像などのメディア用ツールでも、ディスク上の名前を無害化することを確認する。
  it('sanitizes the on-disk basename for a media kind too', async () => {
    // The three media tools have no display name, so the basename is the only
    // name source; the card still renders it, so it gets the same filter.
    // 日本語
    // 3 つのメディアツールには表示名が無いので、名前の出どころは basename だけである。それでもカードは
    // 名前を表示するので、同じフィルタをかける。
    const path = join(workspace, 'char\u200Bt\u202E.png');
    writeFileSync(path, PNG);
    const { callTool, sent } = harness();

    const result = await callTool('qq_send_image', { path });

    expect(isError(result)).toBe(false);
    expect(sent[0]!.fileName).toBe('chart.png');
    expect(textOf(result)).toBe('Image sent (chart.png).');
  });

  // 【補足】メディア用ツールで名前全体が消える場合も 'file' を使い、送信自体は成功することを確認する。
  it('uses the fixed placeholder for a media-kind basename that sanitizes away', async () => {
    // The kind is decided by magic bytes, not by the name, so a file whose
    // whole basename is invisible is still a valid image.
    // 日本語
    // 種類は名前ではなくマジックバイト（先頭バイト）で決まるので、basename 全体が不可視文字のファイルでも
    // 有効な画像である。
    const path = join(workspace, '\u200B\u202E');
    writeFileSync(path, PNG);
    const { callTool, sent } = harness();

    const result = await callTool('qq_send_image', { path });

    expect(isError(result)).toBe(false);
    expect(sent[0]!.fileName).toBe('file');
    expect(textOf(result)).toBe('Image sent (file).');
  });

  // 【補足】単独のサロゲート（ペアになっていない UTF-16 の片割れ）を、上位・下位の両方とも除去することを確認する。
  it('strips a lone surrogate from a display name', async () => {
    const path = join(workspace, 'report.txt');
    writeFileSync(path, 'payload');
    const { call, sent } = harness();

    // Both halves of the surrogate range: a high-only predicate would leave a
    // lone low surrogate (also category Cs) in the name.
    // 日本語
    // サロゲート範囲の両方の半分: 上位だけを判定する条件だと、単独の下位サロゲート（これもカテゴリ Cs）が名前に残る。
    await call({ path, file_name: 'report\uD83D.txt' });
    await call({ path, file_name: 'report\uDC00.txt' });

    expect(sent.map((entry) => entry.fileName)).toEqual([
      'report.txt',
      'report.txt',
    ]);
  });

  // 【補足】ここから先はツールのエラー処理の確認。例外を投げるのではなく、isError: true の
  // ツール結果として LLM に返すこと（LLM が原因を読んで対処できるようにするため）を見ている。
  // まず、セッションにチャットが紐づいていない場合。
  it('fails as a tool result when no chat is bound', async () => {
    const { call, sent } = harness({ resolveChat: () => undefined });

    const result = await call({ path: OUTSIDE_PATH });

    expect(isError(result)).toBe(true);
    expect(textOf(result)).toContain('No QQ chat is bound');
    expect(sent).toHaveLength(0);
  });

  // 【補足】必須引数 path が無い場合。
  it('fails as a tool result when path is missing', async () => {
    const { call, sent } = harness();

    const result = await call({});

    expect(isError(result)).toBe(true);
    expect(textOf(result)).toContain('path is required');
    expect(sent).toHaveLength(0);
  });

  // 【補足】ワークスペース外のパスを指定した場合（readOutboundFile の境界チェックがツール結果として返る）。
  it('fails as a tool result when the path escapes the workspace', async () => {
    const { call, sent } = harness();

    const result = await call({ path: OUTSIDE_PATH });

    expect(isError(result)).toBe(true);
    expect(textOf(result)).toContain('outside the session workspace');
    expect(sent).toHaveLength(0);
  });

  // 【補足】アップロード（sendMedia）が失敗した場合、そのメッセージをツール結果として返し、ログにも残すことを確認する。
  it('reports a send failure from the adapter', async () => {
    const path = join(workspace, 'report.txt');
    writeFileSync(path, 'payload');
    const { call, logs } = harness({}, { ok: false, message: 'upload failed' });

    const result = await call({ path });

    expect(isError(result)).toBe(true);
    expect(textOf(result)).toBe('upload failed');
    expect(logs.some((line) => line.includes('upload failed'))).toBe(true);
  });

  // --- image / video / voice -------------------------------------------------
  // 日本語: --- 画像 / 動画 / 音声 ---
  // 【補足】以下は各形式のマジックバイトを持つテスト用データ。PNG、JPEG、MP4（ftyp ボックス）、
  // SILK（QQ/WeChat の音声形式。先頭に形式バイト 0x02 が付く変種もある）、MP3（ID3 タグ）、WAV、OGG。

  const PNG = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from('body'),
  ]);
  const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
  const MP4 = Buffer.concat([
    Buffer.from([0x00, 0x00, 0x00, 0x18]),
    Buffer.from('ftypisom'),
    Buffer.alloc(8),
  ]);
  const SILK = Buffer.from('#!SILK_V3payload');
  const SILK_WITH_FORMAT_BYTE = Buffer.from('\x02#!SILK_V3payload');
  const MP3 = Buffer.from('ID3\x04\x00payload');
  const WAV = Buffer.concat([
    Buffer.from('RIFF'),
    Buffer.from([0x24, 0x00, 0x00, 0x00]),
    Buffer.from('WAVEfmt '),
  ]);
  const OGG = Buffer.from('OggS\x00\x02payload');

  /** Report a size the real file does not have, without writing it to disk. （実ファイルとは異なるサイズを、ディスクに書かずに報告させる。） */
  function reportSize(size: number): void {
    // 【補足】fstatSync を 1 回だけ差し替え、実ファイルとは異なるサイズを報告させる。大きなファイルを
    // 実際に書かずに、プラットフォームのサイズ上限の検査を試せる。
    const real = fsHooks.realFstatSync!;
    fsHooks.fstatSync.mockImplementationOnce(((fd: number) => {
      const stat = real(fd);
      // Keep the Stats prototype: spreading drops isFile() and friends.
      // 日本語: Stats のプロトタイプを保つ。スプレッド構文（...）で展開すると isFile() などのメソッドが失われる。
      return Object.assign(
        Object.create(Object.getPrototypeOf(stat)) as object,
        stat,
        { size },
      );
    }) as never);
  }

  // 【補足】画像ツールが PNG / JPEG を image 種別として送ることを確認する（判定は拡張子ではなく先頭バイト）。
  it('sends a PNG as an image', async () => {
    const path = join(workspace, 'chart.png');
    writeFileSync(path, PNG);
    const { callTool, sent } = harness();

    const result = await callTool('qq_send_image', { path });

    expect(isError(result)).toBe(false);
    expect(textOf(result)).toBe('Image sent (chart.png).');
    expect(sent).toHaveLength(1);
    expect(sent[0]!.kind).toBe('image');
    expect(sent[0]!.bytes.toString('latin1', 0, 4)).toBe('\x89PNG');
  });

  it('sends a JPEG as an image', async () => {
    const path = join(workspace, 'photo.jpg');
    writeFileSync(path, JPEG);
    const { callTool } = harness();

    const result = await callTool('qq_send_image', { path });

    expect(isError(result)).toBe(false);
    expect(textOf(result)).toBe('Image sent (photo.jpg).');
  });

  // 【補足】GIF は QQ の画像メッセージとして送れないため拒否し、エラー文で「PNG か JPEG」であること、
  // および代替の qq_send_file を案内することを確認する（LLM が自分で別の手段に切り替えられるように）。
  it('rejects a GIF as an image and points at qq_send_file', async () => {
    const path = join(workspace, 'page.gif');
    writeFileSync(path, Buffer.from('GIF89a-payload'));
    const { callTool, sent } = harness();

    const result = await callTool('qq_send_image', { path });

    expect(isError(result)).toBe(true);
    expect(textOf(result)).toContain('qq_send_image:');
    expect(textOf(result)).toContain('PNG or JPEG');
    expect(textOf(result)).toContain('qq_send_file');
    expect(sent).toHaveLength(0);
  });

  // 【補足】動画ツールは MP4 だけを受け付け、それ以外（webm 等）は拒否することを確認する。
  it('sends an MP4 as a video', async () => {
    const path = join(workspace, 'clip.mp4');
    writeFileSync(path, MP4);
    const { callTool, sent } = harness();

    const result = await callTool('qq_send_video', { path });

    expect(isError(result)).toBe(false);
    expect(textOf(result)).toBe('Video sent (clip.mp4).');
    expect(sent[0]!.kind).toBe('video');
  });

  it('rejects a non-MP4 file as a video', async () => {
    const path = join(workspace, 'clip.webm');
    writeFileSync(path, Buffer.from('webm-payload'));
    const { callTool, sent } = harness();

    const result = await callTool('qq_send_video', { path });

    expect(isError(result)).toBe(true);
    expect(textOf(result)).toContain('an MP4 video');
    expect(sent).toHaveLength(0);
  });

  // 【補足】音声ツールが SILK（形式バイト付きも含む）、MP3、WAV、OGG を voice として送ることを確認する。
  it('sends SILK, MP3, WAV and OGG as voice', async () => {
    const samples: Array<[string, Buffer]> = [
      ['a.silk', SILK],
      ['b.silk', SILK_WITH_FORMAT_BYTE],
      ['c.mp3', MP3],
      ['d.wav', WAV],
      ['e.ogg', OGG],
    ];

    for (const [name, bytes] of samples) {
      const path = join(workspace, name);
      writeFileSync(path, bytes);
      const { callTool, sent } = harness();

      const result = await callTool('qq_send_voice', { path });

      expect(isError(result)).toBe(false);
      expect(textOf(result)).toBe(`Voice sent (${name}).`);
      expect(sent[0]!.kind).toBe('voice');
    }
  });

  // 【補足】音声でないファイルは対応形式を案内して拒否することを確認する。
  it('rejects a text file as voice', async () => {
    const path = join(workspace, 'notes.txt');
    writeFileSync(path, 'not audio');
    const { callTool, sent } = harness();

    const result = await callTool('qq_send_voice', { path });

    expect(isError(result)).toBe(true);
    expect(textOf(result)).toContain('SILK, MP3, WAV or OGG');
    expect(sent).toHaveLength(0);
  });

  // 【補足】画像（20 MB）・動画（30 MB）・音声（20 MB）それぞれのプラットフォーム上限（ソフトリミット）を
  // 超えたら拒否することを確認する。汎用ファイルの 20 MiB（2 進）とは単位が異なり、こちらは 10 進の MB。
  it('rejects an image above the platform soft limit', () => {
    const path = join(workspace, 'big.png');
    writeFileSync(path, PNG);
    reportSize(QQ_OUTBOUND_IMAGE_MAX_BYTES + 1);

    expect(() => readOutboundFile(path, workspace, 'image')).toThrow(
      /larger than 20 MB/,
    );
  });

  it('rejects a video above the platform soft limit', () => {
    const path = join(workspace, 'big.mp4');
    writeFileSync(path, MP4);
    reportSize(QQ_OUTBOUND_VIDEO_MAX_BYTES + 1);

    expect(() => readOutboundFile(path, workspace, 'video')).toThrow(
      /larger than 30 MB/,
    );
  });

  it('rejects a voice message above the platform soft limit', () => {
    const path = join(workspace, 'big.wav');
    writeFileSync(path, WAV);
    reportSize(QQ_OUTBOUND_VOICE_MAX_BYTES + 1);

    expect(() => readOutboundFile(path, workspace, 'voice')).toThrow(
      /larger than 20 MB/,
    );
  });
});
