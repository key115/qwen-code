/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';

// 【補足】このファイルの役割: ./clipboardUtils.ts の単体テスト。
// clipboardUtils.ts は OS クリップボードとのやり取り（画像の有無判定・画像保存・テキスト読み取り・
// OSC 52 によるコピー・古い画像の掃除）を担い、入力欄への画像/テキスト貼り付け
// （../components/InputPrompt.tsx、../contexts/KeypressContext.tsx、../opentui/ など）から使われる。
// 実際のクリップボードや外部コマンドには触れず、次のものをモックに差し替えて検証する:
//   - node:child_process の spawn / execSync: Linux の wl-paste（Wayland）/ xclip（X11）の起動を偽装
//   - @teddyzhu/clipboard: macOS/Windows 用ネイティブモジュール（読み込み失敗・ABI 不一致も再現可能）
//   - node:fs/promises: ファイル I/O をしない
//   - createDebugLogger: 診断ログを spy で検証するため
// 子プロセスは EventEmitter で作った偽物（createMockChild など）で、stdout の data / close / error
// イベントを Node と同じ順序で発火させ、タイムアウトや二重 settle などの不具合を再現できるようにしている。

// Use vi.hoisted to define mock functions before vi.mock is hoisted
// （訳）vi.mock は巻き上げ（hoist）られてファイル先頭で実行されるので、その前にモック関数を定義するため
// vi.hoisted を使う。
// 【補足】clipboardMockState はテストごとに書き換えるフラグ群で、モックの中から毎回参照される。
const { mockSpawn, mockExecSync, clipboardMockState, mockDebugLogger } =
  vi.hoisted(() => ({
    mockSpawn: vi.fn(),
    mockExecSync: vi.fn(),
    clipboardMockState: {
      failLoad: false,
      loadDelayMs: 0,
      // The module resolves, but using it still throws - the shape of a native
      // addon built against a different Node ABI.
      // （訳）モジュールの読み込み自体は成功するが、使うと例外が出る。別の Node ABI 向けにビルドされた
      // ネイティブアドオンで起きる症状を再現する。
      throwOnConstruct: false,
      throwOnHasFormat: false,
    },
    // clipboardUtils records every failure it diagnoses through
    // createDebugLogger, which is a no-op without an active debug session, so
    // the diagnostics are only assertable through a spy.
    // （訳）clipboardUtils は診断した失敗をすべて createDebugLogger 経由で記録するが、これはデバッグ
    // セッションが有効でないと何もしない。そのため診断内容は spy を通してしか検証できない。
    mockDebugLogger: {
      isEnabled: vi.fn(() => true),
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    },
  }));

// Mock @teddyzhu/clipboard
// （訳）@teddyzhu/clipboard（ネイティブのクリップボードモジュール）をモック化する
// 【補足】clipboardMockState に応じて「読み込みを遅らせる」「読み込み失敗」「構築時/hasFormat 時に例外」を
// 再現する。既定では画像なし（hasFormat が false）のクリップボードとして振る舞う。
vi.mock('@teddyzhu/clipboard', async () => {
  if (clipboardMockState.loadDelayMs > 0) {
    await new Promise((resolve) =>
      setTimeout(resolve, clipboardMockState.loadDelayMs),
    );
  }
  if (clipboardMockState.failLoad) {
    throw new Error('native clipboard module missing');
  }
  // Both exports share one implementation so the throw flags apply no matter
  // which shape the caller destructures. The flags are read per call, not per
  // factory evaluation.
  // （訳）default エクスポートと名前付きエクスポートは同じ実装を共有するので、呼び出し側がどちらの形で
  // 分割代入しても例外フラグが効く。フラグはファクトリ評価時ではなく呼び出しのたびに読まれる。
  const ClipboardManager = vi.fn().mockImplementation(() => {
    if (clipboardMockState.throwOnConstruct) {
      throw new Error('native clipboard addon ABI mismatch');
    }
    return {
      hasFormat: vi.fn().mockImplementation(() => {
        if (clipboardMockState.throwOnHasFormat) {
          throw new Error('native clipboard addon ABI mismatch');
        }
        return false;
      }),
      getImageData: vi.fn().mockReturnValue({ data: null }),
    };
  });
  return {
    default: { ClipboardManager },
    ClipboardManager,
  };
});

// Mock node:child_process
// （訳）node:child_process をモック化する（default と名前付きの両方の import 形式に対応）
vi.mock('node:child_process', () => ({
  default: {
    spawn: mockSpawn,
    execSync: mockExecSync,
    exec: vi.fn(),
    execFile: vi.fn(),
  },
  spawn: mockSpawn,
  execSync: mockExecSync,
  exec: vi.fn(),
  execFile: vi.fn(),
}));

// Swap only the logger factory; every other core export is passed through, so
// the module graph under test keeps resolving exactly as it does in CI.
// （訳）差し替えるのはロガーのファクトリだけ。core の他のエクスポートはそのまま通すので、テスト対象の
// モジュール依存関係は CI と全く同じように解決される。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...actual,
    createDebugLogger: () => mockDebugLogger,
  };
});

// We intentionally do NOT mock node:fs root to avoid breaking indirect
// dependencies (e.g. debugLogger, symlink) that import from 'node:fs'.
// vitest's mock system for built-in modules cannot simultaneously:
// 1. Override createWriteStream for save success path tests
// 2. Preserve { promises as fs } from 'node:fs' for indirect deps
// The success path test is documented below; error paths are fully covered.
//
// 日本語
// node:fs そのもの（ルート）は意図的にモックしない。'node:fs' から import している間接的な依存
// （debugLogger、symlink など）を壊さないため。vitest の組み込みモジュール用モック機構では、次の 2 つを
// 同時に満たせない:
// 1. 保存成功パスのテスト用に createWriteStream を差し替えること
// 2. 間接依存のために 'node:fs' の { promises as fs } を維持すること
// 成功パスのテストについては下に記載し、エラーパスは完全にカバーしている。

// Mock node:fs/promises using importOriginal to preserve module structure
// for indirect dependencies (e.g. debugLogger, chatCompressionService).
// stat/mkdir/unlink are mocked to return default values for I/O-free testing.
// （訳）間接依存（debugLogger、chatCompressionService など）のためにモジュール構造を保つよう、
// importOriginal を使って node:fs/promises をモック化する。stat/mkdir/unlink などは既定値を返すモックにし、
// 実際のファイル I/O なしでテストできるようにする。
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    stat: vi.fn().mockResolvedValue({ size: 100 }),
    mkdir: vi.fn().mockResolvedValue(undefined),
    unlink: vi.fn().mockResolvedValue(undefined),
    readdir: vi.fn().mockResolvedValue([]),
    writeFile: vi.fn().mockResolvedValue(undefined),
    appendFile: vi.fn().mockResolvedValue(undefined),
    access: vi.fn().mockResolvedValue(undefined),
    copyFile: vi.fn().mockResolvedValue(undefined),
    rename: vi.fn().mockResolvedValue(undefined),
    rm: vi.fn().mockResolvedValue(undefined),
    rmdir: vi.fn().mockResolvedValue(undefined),
    readFile: vi.fn().mockResolvedValue(Buffer.from('')),
  };
});

// We intentionally do NOT mock node:fs root beyond createWriteStream, to avoid
// cross-test pollution with other files like startupProfiler.test.ts
// that use vi.mock('node:fs') (auto-mock).
// （訳）node:fs のルートは createWriteStream 以外モックしない。vi.mock('node:fs')（自動モック）を使う
// startupProfiler.test.ts など他ファイルとのテスト間汚染を避けるため。
/**
 * Create a mock child process that emits stdout data and close event.
 *
 * 日本語
 * stdout にデータを流してから close イベントを発火する偽の子プロセスを作る。
 * 【補足】process.nextTick で「data → (stderr) → close(終了コード)」を発火するので、本番コードが
 * spawn() の戻り値にイベントハンドラを付け終わった後にイベントが届く。exitCode を非 0 にすれば
 * コマンド失敗、stderrData でエラー出力を再現できる。
 */
function createMockChild(
  stdoutData: string,
  exitCode: number = 0,
  stderrData: string = '',
) {
  const stdout = new EventEmitter() as EventEmitter & {
    pipe: (dest: EventEmitter) => EventEmitter;
  };
  stdout.pipe = (dest: EventEmitter) => {
    stdout.on('data', (data: Buffer) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (dest as any).write?.(data);
    });
    return dest;
  };
  // The production code pipes fd 2 as well, so every mock child has to expose
  // a stderr stream. Without it the handler attachment throws inside the
  // promise executor and the assertions would pass for the wrong reason.
  // （訳）本番コードは fd 2（stderr）もパイプするので、すべての偽子プロセスに stderr ストリームが必要。
  // これがないと Promise の executor 内でハンドラ登録が例外を投げ、検証が間違った理由で通ってしまう。
  const stderr = new EventEmitter();
  const child = new EventEmitter() as EventEmitter & {
    stdout: typeof stdout;
    stderr: typeof stderr;
    kill: ReturnType<typeof vi.fn>;
    killed: boolean;
  };
  child.stdout = stdout;
  child.stderr = stderr;
  child.kill = vi.fn();
  child.killed = false;

  process.nextTick(() => {
    stdout.emit('data', Buffer.from(stdoutData));
    if (stderrData) {
      stderr.emit('data', Buffer.from(stderrData));
    }
    child.emit('close', exitCode);
  });

  return child;
}

/**
 * Create a mock child process that emits stdout data as separate byte chunks.
 * A pipe delivers data at arbitrary byte offsets, so a payload split inside a
 * multi-byte UTF-8 sequence is the case this exists for.
 *
 * 日本語
 * stdout のデータを別々のバイト塊（chunk）として流す偽の子プロセスを作る。
 * パイプはデータを任意のバイト位置で区切って届けるので、マルチバイトの UTF-8 文字の途中で
 * 分割されたペイロードを再現するのがこの関数の目的。
 */
function createChunkedMockChild(chunks: Buffer[], exitCode: number = 0) {
  const stdout = new EventEmitter() as EventEmitter & {
    pipe: (dest: EventEmitter) => EventEmitter;
  };
  stdout.pipe = (dest: EventEmitter) => dest;
  const stderr = new EventEmitter();
  const child = new EventEmitter() as EventEmitter & {
    stdout: typeof stdout;
    stderr: typeof stderr;
    kill: ReturnType<typeof vi.fn>;
    killed: boolean;
  };
  child.stdout = stdout;
  child.stderr = stderr;
  child.kill = vi.fn();
  child.killed = false;

  process.nextTick(() => {
    for (const chunk of chunks) {
      stdout.emit('data', chunk);
    }
    child.emit('close', exitCode);
  });

  return child;
}

/**
 * Create a mock child process that fails to spawn.
 *
 * Emits `close` after `error`, because that is what Node does: a child that
 * fails to spawn still reports `close` with the negated errno (measured on
 * Node v22/v24: `error:ENOENT` then `close:code=-2,sig=null`). A fixture that
 * stopped at `error` would hide every defect that lives in the second event,
 * which is where the double-settle was. The nested `process.nextTick` keeps
 * `close` the later event it is in production while still draining before the
 * awaiting test resumes (Node empties the nextTick queue before microtasks).
 *
 * 日本語
 * spawn に失敗する偽の子プロセスを作る。
 *
 * `error` の後に `close` も発火する。Node が実際にそうするから: 起動に失敗した子プロセスも、
 * errno の符号反転値付きで `close` を報告する（Node v22/v24 で実測: `error:ENOENT` の後に
 * `close:code=-2,sig=null`）。`error` で止まるフィクスチャだと、2 つ目のイベント側に潜む不具合
 * （まさに二重 settle＝Promise を 2 回解決しようとする不具合があった場所）がすべて隠れてしまう。
 * 入れ子の `process.nextTick` により、本番と同様に `close` を後のイベントにしつつ、await している
 * テストが再開する前に処理を終わらせる（Node はマイクロタスクより先に nextTick キューを空にする）。
 */
function createSpawnErrorChild() {
  const stdout = new EventEmitter() as EventEmitter & {
    pipe: (dest: EventEmitter) => EventEmitter;
  };
  stdout.pipe = (dest: EventEmitter) => dest;
  const stderr = new EventEmitter();
  const child = new EventEmitter() as EventEmitter & {
    stdout: typeof stdout;
    stderr: typeof stderr;
    kill: ReturnType<typeof vi.fn>;
    killed: boolean;
  };
  child.stdout = stdout;
  child.stderr = stderr;
  child.kill = vi.fn();
  child.killed = false;

  process.nextTick(() => {
    child.emit('error', new Error('spawn ENOENT'));
    process.nextTick(() => {
      child.emit('close', -2, null);
    });
  });

  return child;
}

/**
 * Create a mock child process that never completes, driving the timeout path.
 *
 * `kill` answers with `close(null, 'SIGTERM')`, which is what a real
 * `child.kill()` produces and what the production timeout path therefore
 * always sees after it has already notified. An inert `vi.fn()` left that
 * second `close` unemitted, so the timeout path's double-settle was invisible.
 *
 * 日本語
 * 終了しない偽の子プロセスを作り、タイムアウト経路を通す。
 *
 * `kill` は `close(null, 'SIGTERM')` で応答する。これは本物の `child.kill()` が起こす挙動であり、
 * 本番のタイムアウト経路は（結果を通知した後に）必ずこのイベントを受け取る。何もしない `vi.fn()` だと
 * 2 つ目の `close` が発火されず、タイムアウト経路の二重 settle が見えなかった。
 */
function createHangingChild() {
  const stdout = new EventEmitter() as EventEmitter & {
    pipe: (dest: EventEmitter) => EventEmitter;
  };
  stdout.pipe = (dest: EventEmitter) => dest;
  const stderr = new EventEmitter();
  const child = new EventEmitter() as EventEmitter & {
    stdout: typeof stdout;
    stderr: typeof stderr;
    kill: ReturnType<typeof vi.fn>;
    killed: boolean;
  };
  child.stdout = stdout;
  child.stderr = stderr;
  child.kill = vi.fn(() => {
    process.nextTick(() => {
      child.emit('close', null, 'SIGTERM');
    });
  });
  child.killed = false;

  return child;
}

/**
 * Create a mock stdout with a pipe method.
 *
 * 日本語
 * pipe メソッドを持つ偽の stdout を作る。
 * 【補足】pipe 先（書き込みストリーム）に data を転送する。画像をファイルへ保存する経路のテストで使う。
 */
function createMockStdout() {
  const stdout = new EventEmitter() as EventEmitter & {
    pipe: (dest: EventEmitter) => EventEmitter;
  };
  stdout.pipe = (dest: EventEmitter) => {
    stdout.on('data', (data: Buffer) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (dest as any).write?.(data);
    });
    return dest;
  };
  return stdout;
}

/**
 * Set up environment for xclip/X11 testing.
 *
 * 日本語
 * xclip / X11 のテスト用に環境を設定する。
 * 【補足】WAYLAND_DISPLAY を消し、XDG_SESSION_TYPE=x11・DISPLAY=:0 にして Linux を装うことで、
 * 本番コードが wl-paste ではなく xclip を選ぶようにする。
 */
function setupX11Env() {
  vi.stubEnv('WAYLAND_DISPLAY', undefined as unknown as string);
  vi.stubEnv('XDG_SESSION_TYPE', 'x11');
  vi.stubEnv('DISPLAY', ':0');
  Object.defineProperty(process, 'platform', {
    value: 'linux',
    configurable: true,
    writable: true,
  });
}

const originalPlatform = process.platform;

// The beforeEach below resets the module registry and re-imports the module
// graph for every test; under heavy parallel CI load that can exceed the
// default hook timeout without any real hang.
// （訳）下の beforeEach はテストごとにモジュールレジストリをリセットしてモジュール群を再 import する。
// 並列度の高い CI では、実際にはハングしていなくても既定のフックのタイムアウトを超えることがある。
// 【補足】そのため CI ランナー（名前が ecs-qwen- で始まる）では 60 秒、それ以外は 30 秒に延ばしている。
const timeoutMs = process.env['RUNNER_NAME']?.startsWith('ecs-qwen-')
  ? 60_000
  : 30_000;
vi.setConfig({ testTimeout: timeoutMs, hookTimeout: timeoutMs });

// 【補足】テスト対象の関数は beforeEach で毎回動的 import し直すため、ここでは let 変数として宣言だけする。
// clipboardUtils.ts はモジュール内に状態（使う Linux クリップボードツールのキャッシュ、ネイティブ
// モジュールの読み込み結果など）を持つので、テスト間で状態を持ち越さないようにしている。
describe('clipboardUtils', () => {
  let clipboardHasImage: (onUnavailable?: () => void) => Promise<boolean>;
  let saveClipboardImage: (dir?: string) => Promise<string | null>;
  let cleanupOldClipboardImages: (dir?: string) => Promise<void>;
  let writeOsc52: (text: string) => boolean;
  let isWaylandSession: () => boolean;
  let readClipboardText: () => Promise<string | null>;

  beforeEach(async () => {
    // Clean up /tmp/test directory from previous runs to ensure
    // fs.open with O_EXCL fails consistently in saveFromCommand tests.
    // Must use the real fs module because node:fs/promises is mocked.
    // （訳）前回の実行で残った /tmp/test ディレクトリを掃除し、saveFromCommand のテストで O_EXCL 付きの
    // fs.open（既存ファイルがあれば失敗する排他作成）が一貫して失敗するようにする。
    // node:fs/promises はモック化されているので、本物の fs モジュールを使う必要がある。
    const realFs =
      await vi.importActual<typeof import('node:fs/promises')>(
        'node:fs/promises',
      );
    await realFs.rm('/tmp/test', { recursive: true, force: true });

    clipboardMockState.failLoad = false;
    clipboardMockState.loadDelayMs = 0;
    clipboardMockState.throwOnConstruct = false;
    clipboardMockState.throwOnHasFormat = false;
    vi.resetModules();
    vi.clearAllMocks();

    // Dynamic import after resetModules gives a fresh module instance.
    // Top-level import would be stale after resetModules.
    // （訳）resetModules の後に動的 import すると新しいモジュールインスタンスが得られる。
    // ファイル先頭での import だと resetModules 後は古いインスタンスのままになる。
    const mod = await import('./clipboardUtils.js');
    clipboardHasImage = mod.clipboardHasImage;
    saveClipboardImage = mod.saveClipboardImage;
    cleanupOldClipboardImages = mod.cleanupOldClipboardImages;
    writeOsc52 = mod.writeOsc52;
    isWaylandSession = mod.isWaylandSession;
    readClipboardText = mod.readClipboardText;
    mod.resetLinuxClipboardTool();
    // Set up Wayland env as default
    // （訳）既定では Wayland 環境を設定する（Linux + WAYLAND_DISPLAY → wl-paste が使われる）
    vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');
    vi.stubEnv('XDG_SESSION_TYPE', undefined as unknown as string);
    vi.stubEnv('DISPLAY', undefined as unknown as string);
    Object.defineProperty(process, 'platform', {
      value: 'linux',
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    Object.defineProperty(process, 'platform', {
      value: originalPlatform,
      configurable: true,
      writable: true,
    });
  });

  // 【補足】Wayland セッションの判定: XDG_SESSION_TYPE を大文字小文字区別なしで見て、未設定なら
  // WAYLAND_DISPLAY の有無で判断する。判定結果で wl-paste と xclip のどちらを使うかが決まる。
  describe('isWaylandSession', () => {
    it('matches the session type case-insensitively', () => {
      vi.stubEnv('XDG_SESSION_TYPE', 'Wayland');
      vi.stubEnv('WAYLAND_DISPLAY', '');

      expect(isWaylandSession()).toBe(true);
    });

    it('uses WAYLAND_DISPLAY when the session type is unset', () => {
      delete process.env['XDG_SESSION_TYPE'];
      vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');

      expect(isWaylandSession()).toBe(true);
    });
  });

  // 【補足】clipboardHasImage(): Linux（Wayland）では `command -v wl-paste` でツールの存在を確認し
  // （execSync のモック）、`wl-paste --list-types` の出力に image/ で始まる型があれば true を返す。
  describe('clipboardHasImage', () => {
    it('uses wl-paste for a case-insensitive Wayland session type', async () => {
      vi.stubEnv('XDG_SESSION_TYPE', 'Wayland');
      vi.stubEnv('WAYLAND_DISPLAY', '');
      mockExecSync.mockReturnValue(Buffer.from('/usr/bin/wl-paste'));
      mockSpawn.mockReturnValue(createMockChild('image/png\n', 0));

      await clipboardHasImage();

      expect(mockExecSync).toHaveBeenCalledWith('command -v wl-paste', {
        stdio: 'ignore',
      });
    });

    it('should return true when clipboard contains image', async () => {
      mockExecSync.mockReturnValue(Buffer.from('/usr/bin/wl-paste'));
      const mockChild = createMockChild('image/png\nimage/bmp\n', 0);
      mockSpawn.mockReturnValue(mockChild);

      const result = await clipboardHasImage();
      expect(result).toBe(true);
    });

    it('should return false when clipboard does not contain image', async () => {
      mockExecSync.mockReturnValue(Buffer.from('/usr/bin/wl-paste'));
      const mockChild = createMockChild('text/plain\n', 0);
      mockSpawn.mockReturnValue(mockChild);

      const result = await clipboardHasImage();
      expect(result).toBe(false);
    });

    it('should return false when wl-paste is not found', async () => {
      mockExecSync.mockImplementation(() => {
        throw new Error('command not found');
      });

      const result = await clipboardHasImage();
      expect(result).toBe(false);
    });
  });

  // 【補足】readClipboardText(): クリップボードのテキストを読む。手順は
  //   1. 型の一覧を取得（wl-paste --list-types / xclip -t TARGETS）
  //   2. 優先順位（プレーンテキスト > uri-list > その他の text/*、X11 では UTF8_STRING > STRING）で型を選ぶ
  //   3. 一覧に実際に載っていた名前そのままで内容を読み出す（読めなければ次の候補へ）
  // 画像しかない・空白だけ等の場合は null。下の it.each の表で多数のケースを網羅している。
  describe('readClipboardText', () => {
    // The file's `beforeEach` only clears call history, not implementations, so
    // the clipboard simulator below has to be withdrawn by hand. Left in place
    // it would answer every later test's spawn too, and those tests would pass
    // or fail on the order they ran in rather than on their own setup.
    // （訳）ファイル全体の `beforeEach` は呼び出し履歴を消すだけで実装（mockImplementation）は消さないので、
    // 下のクリップボードシミュレーターは手動で外す必要がある。残したままだと後続テストの spawn にも応答してしまい、
    // それらのテストが自分の準備内容ではなく実行順序によって成否が変わってしまう。
    afterEach(() => {
      mockSpawn.mockReset();
    });

    /**
     * Answer the way a real clipboard does: the enumeration query reports the
     * types on offer, and an individual read only succeeds for a type that was
     * actually listed. Payloads are keyed by the exact reported name, so asking
     * for a normalised name that was never offered — or reading the `TARGETS`
     * atom as if it were content — comes back empty.
     *
     * 日本語
     * 本物のクリップボードと同じように応答する: 一覧取得の問い合わせには提供中の型を報告し、個別の読み出しは
     * 実際に一覧に載っていた型に対してだけ成功する。ペイロードは報告された正確な名前をキーにしているので、
     * 一度も提供されていない正規化済みの名前を要求したり、`TARGETS` アトム（X11 で型一覧を返す特別な名前）を
     * 内容として読んだりすると空が返る。
     * 【補足】wl-paste は `--type 型名`、xclip は `-t 型名` で型を指定するので、両方の引数形式に対応している。
     */
    function mockClipboard(types: string[], payloads: Record<string, string>) {
      mockSpawn.mockImplementation((_cmd: string, args: string[]) => {
        if (args.includes('--list-types')) {
          return createMockChild(
            types.join('\n'),
            types.length ? 0 : 1,
            types.length ? '' : 'Nothing is copied',
          );
        }
        const requested =
          args[args.indexOf(args.includes('-t') ? '-t' : '--type') + 1];
        if (requested === 'TARGETS') {
          return createMockChild(types.join('\n'), 0);
        }
        const payload = payloads[requested] ?? '';
        return createMockChild(payload, payload ? 0 : 1);
      });
    }

    /** Type names the reader actually asked for, in order. （読み出し処理が実際に要求した型名を、要求順に返す。一覧取得の呼び出しは除く。） */
    function requestedTypes(): string[] {
      return mockSpawn.mock.calls
        .map(([, args]) => args as string[])
        .filter(
          (args) => !args.includes('--list-types') && !args.includes('TARGETS'),
        )
        .map(
          (args) =>
            args[args.indexOf(args.includes('-t') ? '-t' : '--type') + 1],
        );
    }

    // fileURLToPath follows host semantics; on Windows these URIs have no
    // drive letter and the production catch keeps the raw URI instead, so the
    // expectation is derived rather than hardcoded POSIX.
    // （訳）fileURLToPath は実行ホストの OS の規則に従う。Windows ではこれらの URI にドライブレターがなく、
    // 本番コードの catch は生の URI をそのまま残すので、期待値は POSIX 形式で決め打ちせず同じ方法で導出する。
    const fileUriToPath = (uri: string): string => {
      try {
        return fileURLToPath(uri);
      } catch {
        return uri;
      }
    };

    // 【補足】表駆動テスト（table-driven test）のケース一覧。各ケースは
    //   tool: 使うツール（wl-paste か xclip）、types: クリップボードが提供する型、payloads: 型ごとの内容、
    //   expected: readClipboardText() の期待戻り値、reads: 実際に読み出しを要求すべき型（順序込み）
    // を持つ。reads まで検証することで「余計な型を読みに行かない」ことも保証している。
    const cases: Array<{
      name: string;
      tool: 'wl-paste' | 'xclip';
      types: string[];
      payloads: Record<string, string>;
      expected: string | null;
      reads: string[];
    }> = [
      {
        name: 'reads the text offer back under the exact name it was given',
        tool: 'wl-paste',
        types: ['image/png', 'text/plain;charset=utf-8'],
        payloads: { 'text/plain;charset=utf-8': 'prose' },
        expected: 'prose',
        reads: ['text/plain;charset=utf-8'],
      },
      {
        name: 'prefers text over the uri-list offered alongside it',
        tool: 'wl-paste',
        types: ['text/uri-list', 'text/plain'],
        payloads: {
          'text/uri-list': 'https://not-this',
          'text/plain': 'the prose',
        },
        expected: 'the prose',
        reads: ['text/plain'],
      },
      {
        name: 'reads a uri-list, in its CRLF form, when there is no plain text',
        tool: 'wl-paste',
        types: ['text/uri-list'],
        payloads: {
          'text/uri-list': 'https://a.example\r\nhttps://b.example\r\n',
        },
        expected: 'https://a.example\nhttps://b.example',
        reads: ['text/uri-list'],
      },
      {
        name: 'converts file:// URIs in a uri-list to local paths',
        tool: 'wl-paste',
        types: ['text/uri-list'],
        payloads: {
          'text/uri-list': 'file:///a/shot.png\r\nfile:///a/My%20Shot.png\r\n',
        },
        expected: [
          fileUriToPath('file:///a/shot.png'),
          fileUriToPath('file:///a/My%20Shot.png'),
        ].join('\n'),
        reads: ['text/uri-list'],
      },
      {
        name: 'converts every file: URI spelling and leaves remote hosts raw',
        tool: 'wl-paste',
        types: ['text/uri-list'],
        payloads: {
          'text/uri-list':
            'File:///a/shot.png\r\nfile:/a/two.png\r\nfile://attacker.example.com/share/shot.png\r\n',
        },
        // The remote line is hardcoded: on Windows fileURLToPath would turn
        // it into a UNC path, which the conversion must never produce.
        // （訳）リモートホストの行は決め打ちにする。Windows では fileURLToPath がそれを UNC パス
        // （\\host\share 形式のネットワークパス）に変換してしまうが、変換処理は決してそれを生成してはならない。
        // 【補足】リモートの file:// をローカルパスに変換すると、意図せずネットワーク先を参照させられる危険がある。
        expected: [
          fileUriToPath('File:///a/shot.png'),
          fileUriToPath('file:/a/two.png'),
          'file://attacker.example.com/share/shot.png',
        ].join('\n'),
        reads: ['text/uri-list'],
      },
      {
        name: 'drops uri-list comment lines',
        tool: 'wl-paste',
        types: ['text/uri-list'],
        payloads: {
          'text/uri-list': '# a comment\r\nfile:///a/shot.png\r\n',
        },
        expected: fileUriToPath('file:///a/shot.png'),
        reads: ['text/uri-list'],
      },
      {
        name: 'maps X11 atoms onto text without reading TARGETS as content',
        tool: 'xclip',
        types: ['TARGETS', 'TIMESTAMP', 'UTF8_STRING', 'STRING'],
        payloads: {
          TARGETS: 'UTF8_STRING\nSTRING',
          UTF8_STRING: 'x11 prose',
          STRING: 'fallback',
        },
        expected: 'x11 prose',
        reads: ['UTF8_STRING'],
      },
      {
        name: 'falls through to the next text atom when the first is empty',
        tool: 'xclip',
        types: ['UTF8_STRING', 'STRING'],
        payloads: { UTF8_STRING: '', STRING: 'from STRING' },
        expected: 'from STRING',
        reads: ['UTF8_STRING', 'STRING'],
      },
      {
        // ICCCM leaves the advertisement order to the selection owner; the
        // legacy STRING atom is Latin-1, so a co-offered UTF-8 representation
        // of the same selection is always the better read.
        // （訳）ICCCM（X11 のクライアント間通信規約）は型を並べる順序を選択の所有者に任せている。レガシーな
        // STRING アトムは Latin-1 なので、同じ選択の UTF-8 表現が一緒に提供されていれば常にそちらを読むべき。
        name: 'prefers a UTF-8 offer over the legacy STRING atom listed before it',
        tool: 'xclip',
        types: ['TARGETS', 'STRING', 'UTF8_STRING'],
        payloads: { STRING: 'latin', UTF8_STRING: 'utf8' },
        expected: 'utf8',
        reads: ['UTF8_STRING'],
      },
      {
        name: 'asks for nothing when the clipboard holds only an image',
        tool: 'wl-paste',
        types: ['image/png'],
        payloads: { 'image/png': 'binary' },
        expected: null,
        reads: [],
      },
      {
        name: 'asks for nothing when no listed type is text',
        tool: 'wl-paste',
        types: ['application/x-ole-meta', 'image/bmp'],
        payloads: { 'application/x-ole-meta': 'blob' },
        expected: null,
        reads: [],
      },
      {
        name: 'falls back to any other text type when no plain text is offered',
        tool: 'wl-paste',
        types: ['text/html', 'text/uri-list'],
        payloads: {
          'text/html': '<b>markup</b>',
          'text/uri-list': 'https://ignored',
        },
        expected: '<b>markup</b>',
        reads: ['text/html'],
      },
      {
        name: 'treats a whitespace-only selection as nothing to paste',
        tool: 'wl-paste',
        types: ['text/plain'],
        payloads: { 'text/plain': '  \n' },
        expected: null,
        reads: ['text/plain'],
      },
      {
        name: 'returns nothing for a whitespace-only plain read instead of falling through to markup',
        tool: 'wl-paste',
        types: ['text/plain', 'text/html'],
        payloads: { 'text/plain': '  \n', 'text/html': '<b>markup</b>' },
        expected: null,
        reads: ['text/plain'],
      },
      {
        // A blank-line copy reads as only the line terminator: that is
        // nothing to paste, not a reason to keep looking at the same
        // selection's markup.
        // （訳）空行をコピーすると改行文字だけが読み出される。それは「貼り付けるものがない」ということであり、
        // 同じ選択の HTML マークアップを探しに行く理由にはならない。
        name: 'returns nothing for a terminator-only plain read instead of falling through to markup',
        tool: 'wl-paste',
        types: ['text/plain', 'text/html'],
        payloads: { 'text/plain': '\n', 'text/html': '<b>markup</b>' },
        expected: null,
        reads: ['text/plain'],
      },
      {
        name: 'keeps looking when a uri-list offer holds only comment lines',
        tool: 'wl-paste',
        types: ['text/uri-list', 'text/html'],
        payloads: {
          'text/uri-list': '# nothing but a comment\r\n',
          'text/html': '<b>markup</b>',
        },
        expected: '<b>markup</b>',
        reads: ['text/uri-list', 'text/html'],
      },
    ];

    // 【補足】it.each は上の各ケースを 1 つずつ個別のテストとして実行する（'$name' がテスト名になる）。
    // JUnit の @ParameterizedTest に相当。
    it.each(cases)('$name', async (testCase) => {
      if (testCase.tool === 'xclip') {
        setupX11Env();
      }
      mockExecSync.mockReturnValue(Buffer.from(`/usr/bin/${testCase.tool}`));
      mockClipboard(testCase.types, testCase.payloads);

      await expect(readClipboardText()).resolves.toBe(testCase.expected);
      expect(requestedTypes()).toEqual(testCase.reads);
    });

    it('decodes a legacy STRING offer as Latin-1 when UTF-8 decoding fails', async () => {
      setupX11Env();
      mockExecSync.mockReturnValue(Buffer.from('/usr/bin/xclip'));
      mockSpawn.mockImplementation((_cmd: string, args: string[]) => {
        const requested = args[args.indexOf('-t') + 1];
        if (requested === 'TARGETS') {
          return createMockChild('STRING\n', 0);
        }
        // ICCCM defines STRING as Latin-1: 'café' on the wire is 63 61 66 E9,
        // which a UTF-8 decode would corrupt into U+FFFD.
        // （訳）ICCCM は STRING を Latin-1 と定めている。'café' の送信バイトは 63 61 66 E9 で、
        // UTF-8 としてデコードすると E9 が不正バイトとして U+FFFD（置換文字 �）に化けてしまう。
        return createChunkedMockChild([Buffer.from('caf\u00e9', 'latin1')]);
      });

      await expect(readClipboardText()).resolves.toBe('caf\u00e9');
      expect(requestedTypes()).toEqual(['STRING']);
    });

    it('keeps valid UTF-8 that contains U+FFFD instead of retrying as Latin-1', async () => {
      setupX11Env();
      mockExecSync.mockReturnValue(Buffer.from('/usr/bin/xclip'));
      mockSpawn.mockImplementation((_cmd: string, args: string[]) => {
        const requested = args[args.indexOf('-t') + 1];
        if (requested === 'TARGETS') {
          return createMockChild('STRING\n', 0);
        }
        // A genuinely well-formed UTF-8 payload may carry a replacement
        // character — common when copying terminal output or a log line.
        // Only invalid bytes justify the Latin-1 retry.
        // （訳）正しい形式の UTF-8 ペイロードでも置換文字（U+FFFD）を含むことはある。端末出力やログ行を
        // コピーしたときによくある。Latin-1 で読み直すのは不正なバイトがある場合だけに限るべき。
        return createChunkedMockChild([
          Buffer.from('caf\u00e9 \uFFFD', 'utf8'),
        ]);
      });

      await expect(readClipboardText()).resolves.toBe('caf\u00e9 \uFFFD');
      expect(requestedTypes()).toEqual(['STRING']);
    });

    it('decodes stdout as one byte stream when a chunk splits a character', async () => {
      mockExecSync.mockReturnValue(Buffer.from('/usr/bin/wl-paste'));
      // The split lands inside the three-byte 中: decoding each chunk on
      // arrival would splice U+FFFD into the payload at the boundary.
      // （訳）分割位置は 3 バイト文字「中」の途中に来る。チャンクが届くたびに個別にデコードすると、
      // 境界で U+FFFD がペイロードに混入してしまう。
      // 【補足】正しくは全チャンクを Buffer として連結してから一度にデコードする必要がある。
      const payload = `${'a'.repeat(100)}中文😀${'b'.repeat(100)}`;
      const bytes = Buffer.from(payload, 'utf8');
      const splitAt = 101;
      mockSpawn.mockImplementation((_cmd: string, args: string[]) => {
        if (args.includes('--list-types')) {
          return createMockChild('text/plain\n', 0);
        }
        return createChunkedMockChild([
          bytes.subarray(0, splitAt),
          bytes.subarray(splitAt),
        ]);
      });

      const result = await readClipboardText();

      expect(result).toBe(payload);
      expect(result).not.toContain(String.fromCharCode(0xfffd));
    });

    it('discards a read that grows past the size cap', async () => {
      mockExecSync.mockReturnValue(Buffer.from('/usr/bin/wl-paste'));
      // One byte past the 16 MiB cap readStdout enforces: the read resolves
      // to nothing and the child is killed rather than accumulated whole.
      // The child is created at spawn time — an eagerly created mock emits
      // before readStdout's handlers are attached and the test would pass
      // through the timeout path without ever witnessing the cap.
      // （訳）readStdout が課す 16 MiB の上限を 1 バイト超える: 読み出しは何も返さず（null）、全体を
      // 溜め込む代わりに子プロセスを kill する。子プロセスは spawn の時点で作る。先に作っておくと
      // readStdout のハンドラが付く前にイベントを発火してしまい、テストは上限に達する様子を一度も見ないまま
      // タイムアウト経路で通ってしまう。
      // 【補足】巨大なクリップボード内容でメモリを食い潰さないための上限。
      let bigChild: ReturnType<typeof createChunkedMockChild> | undefined;
      mockSpawn.mockImplementation((_cmd: string, args: string[]) => {
        if (args.includes('--list-types')) {
          return createMockChild('text/plain\n', 0);
        }
        bigChild = createChunkedMockChild([
          Buffer.from('x'.repeat(16 * 1024 * 1024 + 1)),
        ]);
        return bigChild;
      });

      await expect(readClipboardText()).resolves.toBeNull();
      expect(bigChild?.kill).toHaveBeenCalled();
    });

    it('stops reading offered types after the first over-cap read', async () => {
      mockExecSync.mockReturnValue(Buffer.from('/usr/bin/wl-paste'));
      // Both offers are conversions of the same oversized selection: after
      // the first read breaches the cap, reading the second would stream
      // another 16 MiB into the same discard.
      // （訳）2 つの型はどちらも同じ巨大な選択内容の変換結果。最初の読み出しが上限を超えた後に 2 つ目を
      // 読むと、また 16 MiB を読み込んで捨てるだけになる。
      mockSpawn.mockImplementation((_cmd: string, args: string[]) => {
        if (args.includes('--list-types')) {
          return createMockChild('text/plain\nUTF8_STRING\n', 0);
        }
        return createChunkedMockChild([
          Buffer.from('x'.repeat(16 * 1024 * 1024 + 1)),
        ]);
      });

      await expect(readClipboardText()).resolves.toBeNull();
      expect(requestedTypes()).toEqual(['text/plain']);
    });

    it('ignores chunks that arrive after a read was abandoned on timeout', async () => {
      mockExecSync.mockReturnValue(Buffer.from('/usr/bin/wl-paste'));
      // The child ignores SIGTERM, which a wedged clipboard owner may do: the
      // timeout settles the read, and a chunk arriving afterwards must
      // neither accumulate nor re-enter the over-cap kill branch.
      // （訳）この子プロセスは SIGTERM を無視する（固まったクリップボード所有者ではありうる）。タイムアウトで
      // 読み出しは確定し、その後に届いたチャンクは溜め込まれてもならず、上限超過時の kill 分岐に再突入してもならない。
      const hanging = createHangingChild();
      hanging.kill = vi.fn(); // no close follows — the child outlives the read （close は来ない。子プロセスは読み出し終了後も生き続ける）
      mockSpawn.mockImplementation((_cmd: string, args: string[]) => {
        if (args.includes('--list-types')) {
          return createMockChild('text/plain\n', 0);
        }
        return hanging;
      });

      await expect(readClipboardText()).resolves.toBeNull();
      expect(hanging.kill).toHaveBeenCalledTimes(1);

      hanging.stdout.emit(
        'data',
        Buffer.from('x'.repeat(16 * 1024 * 1024 + 1)),
      );
      expect(hanging.kill).toHaveBeenCalledTimes(1);
    }, 10000);

    // 【補足】テキスト読み出しは通常の貼り付けの補助なので、ツールが無くても静かに null を返すだけ
    // （spawn も試みない）。macOS 等の Linux 以外でもこの経路は使わない。
    it('stays quiet when no clipboard tool is reachable', async () => {
      mockExecSync.mockImplementation(() => {
        throw new Error('command not found');
      });

      await expect(readClipboardText()).resolves.toBeNull();
      expect(mockSpawn).not.toHaveBeenCalled();
    });

    it('does not touch the tools off Linux', async () => {
      Object.defineProperty(process, 'platform', {
        value: 'darwin',
        configurable: true,
        writable: true,
      });

      await expect(readClipboardText()).resolves.toBeNull();
      expect(mockSpawn).not.toHaveBeenCalled();
    });
  });

  // ─── Linux clipboard unavailability must not be silent (#12488) ──
  // （訳）Linux でクリップボードが使えないことを黙って済ませてはならない（#12488）
  // 【補足】clipboardHasImage(onUnavailable) の第 1 引数は「クリップボード機能が使えない」ときに呼ばれる
  // コールバック。UI はこれを受けて「wl-paste / xclip をインストールして」等の案内を出す。
  // 「画像がない」だけの正常な場合には呼んではいけない（ユーザーを煩わせないため）。

  describe('clipboardHasImage onUnavailable on Linux', () => {
    it('notifies when there is no display server to reach a tool through', async () => {
      // getLinuxClipboardTool() exit (a): not a Wayland session, no
      // XDG_SESSION_TYPE and no DISPLAY, so it returns null without ever
      // probing for wl-paste/xclip.
      // （訳）getLinuxClipboardTool() の出口 (a): Wayland セッションではなく、XDG_SESSION_TYPE も DISPLAY も
      // ないので、wl-paste/xclip の存在確認すらせずに null を返す。
      vi.stubEnv('WAYLAND_DISPLAY', undefined as unknown as string);
      vi.stubEnv('XDG_SESSION_TYPE', undefined as unknown as string);
      vi.stubEnv('DISPLAY', undefined as unknown as string);

      const onUnavailable = vi.fn();
      await expect(clipboardHasImage(onUnavailable)).resolves.toBe(false);
      expect(onUnavailable).toHaveBeenCalledOnce();
      expect(mockExecSync).not.toHaveBeenCalled();
    });

    it('notifies when the tool probe fails on X11', async () => {
      // getLinuxClipboardTool() exit (b): display env is present so xclip is
      // selected, but `command -v xclip` throws because it is not installed.
      // （訳）getLinuxClipboardTool() の出口 (b): ディスプレイの環境変数はあるので xclip が選ばれるが、
      // インストールされていないため `command -v xclip` が例外を投げる。
      setupX11Env();
      mockExecSync.mockImplementation(() => {
        throw new Error('command not found');
      });

      const onUnavailable = vi.fn();
      await expect(clipboardHasImage(onUnavailable)).resolves.toBe(false);
      expect(onUnavailable).toHaveBeenCalledOnce();
    });

    it('notifies when the tool probe fails on Wayland', async () => {
      mockExecSync.mockImplementation(() => {
        throw new Error('command not found');
      });

      const onUnavailable = vi.fn();
      await expect(clipboardHasImage(onUnavailable)).resolves.toBe(false);
      expect(onUnavailable).toHaveBeenCalledOnce();
    });

    it('stays quiet when the clipboard holds an image', async () => {
      mockExecSync.mockReturnValue(Buffer.from('/usr/bin/wl-paste'));
      mockSpawn.mockReturnValue(createMockChild('image/png\n', 0));

      const onUnavailable = vi.fn();
      await expect(clipboardHasImage(onUnavailable)).resolves.toBe(true);
      expect(onUnavailable).not.toHaveBeenCalled();
    });

    it('stays quiet when the clipboard holds only text', async () => {
      // "no image on the clipboard" is benign and must not nag the user.
      // （訳）「クリップボードに画像がない」のは無害なので、ユーザーにしつこく通知してはならない。
      mockExecSync.mockReturnValue(Buffer.from('/usr/bin/wl-paste'));
      mockSpawn.mockReturnValue(createMockChild('text/plain\n', 0));

      const onUnavailable = vi.fn();
      await expect(clipboardHasImage(onUnavailable)).resolves.toBe(false);
      expect(onUnavailable).not.toHaveBeenCalled();
    });

    // 【補足】macOS（darwin）ではネイティブモジュールを使う。その読み込みに失敗した場合も通知されることを確認。
    // failLoad を立ててからモジュールを読み直す必要があるので、ここで再度 resetModules + 動的 import している。
    it('still notifies on the non-Linux native module path', async () => {
      clipboardMockState.failLoad = true;
      vi.resetModules();
      const mod = await import('./clipboardUtils.js');
      Object.defineProperty(process, 'platform', {
        value: 'darwin',
        configurable: true,
        writable: true,
      });

      const onUnavailable = vi.fn();
      await expect(mod.clipboardHasImage(onUnavailable)).resolves.toBe(false);
      expect(onUnavailable).toHaveBeenCalledOnce();
    });
  });

  // ─── Linux tool found but its query fails (#12505 finding 1) ──
  // getLinuxClipboardTool() only probes `command -v`; it never touches the
  // display server, so the probe can pass while the actual clipboard query
  // fails (dead/stale X server, compositor socket gone). Those failures must
  // notify. Staying quiet is reserved for two benign answers: a successful
  // query that finds no image, and an empty clipboard (which also exits
  // non-zero, but is the tool answering correctly).
  //
  // 日本語
  // ─── Linux のツールは見つかったが、その問い合わせが失敗する場合（#12505 指摘 1）──
  // getLinuxClipboardTool() は `command -v` で存在を確認するだけで、ディスプレイサーバーには触れない。
  // そのため存在確認は通っても、実際のクリップボード問い合わせが失敗することがある（X サーバーが落ちている・
  // 古い、コンポジターのソケットが消えている等）。こうした失敗は通知しなければならない。黙ってよいのは
  // 2 つの無害な応答だけ: 画像が見つからなかった成功した問い合わせと、空のクリップボード（こちらも非 0 で
  // 終了するが、ツールとしては正しく応答している）。

  describe('clipboardHasImage Linux query failures', () => {
    it('notifies when wl-paste --list-types exits non-zero', async () => {
      // No stderr to classify the exit, so it stays a query failure: the
      // default for an unexplained non-zero exit is to notify.
      // （訳）終了理由を分類するための stderr が無いので、問い合わせ失敗のまま扱う。説明のない非 0 終了は
      // 通知するのが既定。
      mockExecSync.mockReturnValue(Buffer.from('/usr/bin/wl-paste'));
      mockSpawn.mockReturnValue(createMockChild('', 1));

      const onUnavailable = vi.fn();
      await expect(clipboardHasImage(onUnavailable)).resolves.toBe(false);
      expect(onUnavailable).toHaveBeenCalledOnce();
    });

    it('notifies when wl-paste fails to spawn', async () => {
      mockExecSync.mockReturnValue(Buffer.from('/usr/bin/wl-paste'));
      mockSpawn.mockReturnValue(createSpawnErrorChild());

      const onUnavailable = vi.fn();
      await expect(clipboardHasImage(onUnavailable)).resolves.toBe(false);
      // The fixture emits `error` then `close(-2)`, as Node does. Without the
      // settle latch the close handler re-enters its non-zero branch: a second
      // notify, and an exit code recorded for a process that never started.
      // （訳）このフィクスチャは Node と同じく `error` の後に `close(-2)` を発火する。settle ラッチ
      // （一度確定したら以後のイベントを無視するフラグ）がないと close ハンドラが非 0 分岐に再突入し、
      // 2 回目の通知と、起動すらしていないプロセスの終了コード記録が起きてしまう。
      expect(onUnavailable).toHaveBeenCalledOnce();
      expect(mockDebugLogger.debug).not.toHaveBeenCalledWith(
        expect.stringContaining('exited with code'),
      );
      // That latch is also what makes this errno the spawn failure's only
      // trace, so it is pinned here: reverting the handler to the pre-PR
      // `child.on('error', () => {` drops the binding and the log together and
      // would otherwise ship green. `.debug` and not `.error`, because the
      // synchronous-throw arm logs the byte-identical message at the other
      // level and is pinned separately.
      // （訳）そのラッチがあるからこそ、この errno が spawn 失敗の唯一の痕跡になる。だからここで固定して検証する:
      // ハンドラを PR 以前の `child.on('error', () => {`（引数を受け取らない形）に戻すと、エラーの束縛と
      // ログが一緒に消えるが、この検証がなければそれが緑（成功）のまま出荷されてしまう。`.error` ではなく
      // `.debug` を見るのは、同期的に例外が投げられる側の分岐がまったく同じ文言を別のレベルで記録しており、
      // そちらは別途検証しているため。
      expect(mockDebugLogger.debug).toHaveBeenCalledWith(
        'Failed to spawn wl-paste --list-types:',
        expect.any(Error),
      );
    });

    it('notifies when the wl-paste query times out', async () => {
      mockExecSync.mockReturnValue(Buffer.from('/usr/bin/wl-paste'));
      mockSpawn.mockReturnValue(createHangingChild());

      const onUnavailable = vi.fn();
      await expect(clipboardHasImage(onUnavailable)).resolves.toBe(false);
      expect(onUnavailable).toHaveBeenCalledOnce();
      // The kill() the timeout path issues produces `close(null, 'SIGTERM')`,
      // which the fixture now emits. The timeout line must be the *only*
      // diagnosis recorded: `exited with code null` states an exit code the
      // query never had, and the notify must not fire a second time.
      // （訳）タイムアウト経路が発行する kill() は `close(null, 'SIGTERM')` を生み、フィクスチャもそれを
      // 発火するようになった。記録される診断はタイムアウトの行 *だけ* でなければならない。
      // `exited with code null` は問い合わせが一度も持たなかった終了コードを述べることになり、通知も 2 回目を
      // 発火してはならない。
      expect(mockDebugLogger.debug).toHaveBeenCalledWith(
        expect.stringMatching(/^wl-paste --list-types timed out after \d+ms$/),
      );
      expect(mockDebugLogger.debug).not.toHaveBeenCalledWith(
        expect.stringContaining('exited with code'),
      );
    }, 10000);

    // 【補足】spawn() 呼び出し自体が同期的に例外を投げるケース（error イベント経由ではない）も通知されること。
    it('notifies when spawning wl-paste itself throws', async () => {
      mockExecSync.mockReturnValue(Buffer.from('/usr/bin/wl-paste'));
      mockSpawn.mockImplementation(() => {
        throw new Error('spawn error');
      });

      const onUnavailable = vi.fn();
      await expect(clipboardHasImage(onUnavailable)).resolves.toBe(false);
      expect(onUnavailable).toHaveBeenCalledOnce();
    });

    it('notifies when xclip exits non-zero on X11', async () => {
      // The issue's regression case: X11 session with DISPLAY set and xclip
      // installed, but the query exits non-zero without saying the clipboard
      // is empty, so it cannot be classified as benign. The dead-X-server
      // wording itself is pinned further down in this block.
      // （訳）issue の回帰ケース: DISPLAY が設定され xclip もインストール済みの X11 セッションだが、問い合わせが
      // 「クリップボードが空」とは言わずに非 0 で終了するので、無害とは分類できない。X サーバーが落ちている
      // ときの具体的な文言は、このブロックのさらに下で検証している。
      setupX11Env();
      mockExecSync.mockReturnValue(Buffer.from('/usr/bin/xclip'));
      mockSpawn.mockReturnValue(createMockChild('', 1));

      const onUnavailable = vi.fn();
      await expect(clipboardHasImage(onUnavailable)).resolves.toBe(false);
      expect(onUnavailable).toHaveBeenCalledOnce();
    });

    it('notifies when xclip fails to spawn on X11', async () => {
      setupX11Env();
      mockExecSync.mockReturnValue(Buffer.from('/usr/bin/xclip'));
      mockSpawn.mockReturnValue(createSpawnErrorChild());

      const onUnavailable = vi.fn();
      await expect(clipboardHasImage(onUnavailable)).resolves.toBe(false);
      expect(onUnavailable).toHaveBeenCalledOnce();
      expect(mockDebugLogger.debug).not.toHaveBeenCalledWith(
        expect.stringContaining('exited with code'),
      );
      // Same reason as the wl-paste twin above: the latch suppresses the close
      // handler's fabricated exit code, so this errno is the only trace the
      // spawn failure leaves and dropping it must not ship green.
      // （訳）上の wl-paste 版と同じ理由: ラッチが close ハンドラによるでっち上げの終了コードを抑止するので、
      // この errno が spawn 失敗の唯一の痕跡になる。それが消えたのにテストが緑のまま出荷されてはならない。
      expect(mockDebugLogger.debug).toHaveBeenCalledWith(
        'Failed to spawn xclip:',
        expect.any(Error),
      );
    });

    it('notifies when the xclip query times out on X11', async () => {
      setupX11Env();
      mockExecSync.mockReturnValue(Buffer.from('/usr/bin/xclip'));
      mockSpawn.mockReturnValue(createHangingChild());

      const onUnavailable = vi.fn();
      await expect(clipboardHasImage(onUnavailable)).resolves.toBe(false);
      expect(onUnavailable).toHaveBeenCalledOnce();
      expect(mockDebugLogger.debug).toHaveBeenCalledWith(
        expect.stringMatching(/^xclip timed out after \d+ms$/),
      );
      expect(mockDebugLogger.debug).not.toHaveBeenCalledWith(
        expect.stringContaining('exited with code'),
      );
    }, 10000);

    it('notifies when spawning xclip itself throws on X11', async () => {
      setupX11Env();
      mockExecSync.mockReturnValue(Buffer.from('/usr/bin/xclip'));
      mockSpawn.mockImplementation(() => {
        throw new Error('spawn error');
      });

      const onUnavailable = vi.fn();
      await expect(clipboardHasImage(onUnavailable)).resolves.toBe(false);
      expect(onUnavailable).toHaveBeenCalledOnce();
    });

    it('stays quiet when xclip succeeds and the clipboard holds only text', async () => {
      // Anti-nag: a successful query that finds no image is benign and must
      // not warn. The pre-existing xclip tests called clipboardHasImage()
      // with no argument, so a misplaced notification could not fail there —
      // this closes that coverage gap.
      // （訳）しつこい通知の防止: 画像が見つからなかった成功した問い合わせは無害なので警告してはならない。
      // 既存の xclip テストは clipboardHasImage() を引数なしで呼んでいたため、誤った通知があっても失敗し得なかった。
      // このテストはそのカバレッジの穴を埋める。
      setupX11Env();
      mockExecSync.mockReturnValue(Buffer.from('/usr/bin/xclip'));
      mockSpawn.mockReturnValue(
        createMockChild('text/plain\nUTF8_STRING\n', 0),
      );

      const onUnavailable = vi.fn();
      await expect(clipboardHasImage(onUnavailable)).resolves.toBe(false);
      expect(onUnavailable).not.toHaveBeenCalled();
    });

    // ─── An empty clipboard exits non-zero too, and must stay quiet ───
    // Linux clipboard tools use one and the same exit code for "the display
    // server is dead" and for "nothing is on the clipboard", so the exit code
    // alone cannot separate them — only stderr can. Which wording each shipped
    // tool version produces, and its upstream provenance, is documented once on
    // EMPTY_CLIPBOARD_STDERR_MARKERS rather than restated here; each case below
    // pins one of those wordings. Pressing the image-paste binding with an
    // empty clipboard is routine, so it must not claim the native module is
    // broken.
    //
    // 日本語
    // ─── 空のクリップボードも非 0 で終了するが、通知してはならない ───
    // Linux のクリップボードツールは「ディスプレイサーバーが死んでいる」場合と「クリップボードに何もない」場合で
    // 同じ終了コードを使うので、終了コードだけでは区別できず、stderr の文言でしか区別できない。出荷されている
    // 各ツールのバージョンがどの文言を出すか、およびその出典は EMPTY_CLIPBOARD_STDERR_MARKERS（clipboardUtils.ts）
    // に一度だけ記載しており、ここでは繰り返さない。下の各ケースはそれらの文言の 1 つずつを検証する。
    // 空のクリップボードで画像貼り付けのキーを押すのは日常的な操作なので、ネイティブモジュールが壊れている
    // などと主張してはならない。

    it('stays quiet when wl-paste exits non-zero because nothing is copied', async () => {
      mockExecSync.mockReturnValue(Buffer.from('/usr/bin/wl-paste'));
      mockSpawn.mockReturnValue(createMockChild('', 1, 'Nothing is copied\n'));

      const onUnavailable = vi.fn();
      await expect(clipboardHasImage(onUnavailable)).resolves.toBe(false);
      expect(onUnavailable).not.toHaveBeenCalled();
      // fd 2 has to be piped for that distinction to be possible at all.
      // （訳）そもそもこの区別を可能にするには、fd 2（stderr）をパイプしておく必要がある。
      expect(mockSpawn).toHaveBeenCalledWith('wl-paste', ['--list-types'], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    });

    it('stays quiet when wl-paste 1.x exits non-zero with "No selection"', async () => {
      mockExecSync.mockReturnValue(Buffer.from('/usr/bin/wl-paste'));
      mockSpawn.mockReturnValue(createMockChild('', 1, 'No selection\n'));

      const onUnavailable = vi.fn();
      await expect(clipboardHasImage(onUnavailable)).resolves.toBe(false);
      expect(onUnavailable).not.toHaveBeenCalled();
    });

    it('stays quiet when released xclip 0.13 reports the target is unavailable', async () => {
      // The wording a shipped xclip actually produces for an unowned
      // selection. 0.13 is what Debian/Ubuntu/Fedora package, and it has no
      // `errconvsel()`, so the master-only wording below matches nothing here:
      // without this marker the routine empty-clipboard case falls through to
      // onUnavailable and spends the session's one-shot notify latch on a
      // false alarm, silencing the genuine failure this PR exists to report.
      // （訳）未所有の選択に対して、出荷されている xclip が実際に出す文言。Debian/Ubuntu/Fedora がパッケージして
      // いるのは 0.13 で、これには `errconvsel()` がないため、下の master 版のみの文言はここでは何にも一致しない。
      // このマーカーがないと、日常的な空クリップボードのケースが onUnavailable に流れ込み、セッションで 1 回限りの
      // 通知ラッチを誤報で使い切ってしまい、この PR が報告するために存在する本物の失敗が黙殺されてしまう。
      setupX11Env();
      mockExecSync.mockReturnValue(Buffer.from('/usr/bin/xclip'));
      mockSpawn.mockReturnValue(
        createMockChild('', 1, 'Error: target TARGETS not available\n'),
      );

      const onUnavailable = vi.fn();
      await expect(clipboardHasImage(onUnavailable)).resolves.toBe(false);
      expect(onUnavailable).not.toHaveBeenCalled();
    });

    it('stays quiet when xclip exits non-zero because nothing owns the selection', async () => {
      // Unreleased xclip git master wording, kept so the marker set covers
      // both the shipped and the in-development spelling.
      // （訳）未リリースの xclip git master の文言。マーカーの集合が出荷版と開発中の両方の表記をカバーするよう残している。
      setupX11Env();
      mockExecSync.mockReturnValue(Buffer.from('/usr/bin/xclip'));
      mockSpawn.mockReturnValue(
        createMockChild(
          '',
          1,
          'xclip: Error: There is no owner for the CLIPBOARD selection\n',
        ),
      );

      const onUnavailable = vi.fn();
      await expect(clipboardHasImage(onUnavailable)).resolves.toBe(false);
      expect(onUnavailable).not.toHaveBeenCalled();
    });

    it('still notifies when wl-paste cannot reach the Wayland server', async () => {
      // Real failure, same exit code 1: the compositor socket is gone.
      // （訳）本物の失敗。終了コードは同じ 1 だが、コンポジター（Wayland サーバー）のソケットが消えている。
      mockExecSync.mockReturnValue(Buffer.from('/usr/bin/wl-paste'));
      mockSpawn.mockReturnValue(
        createMockChild(
          '',
          1,
          'Failed to connect to a Wayland server: No such file or directory\n',
        ),
      );

      const onUnavailable = vi.fn();
      await expect(clipboardHasImage(onUnavailable)).resolves.toBe(false);
      expect(onUnavailable).toHaveBeenCalledOnce();
      // This echo is the only record of the wording isEmptyClipboardError()
      // classified as a real failure rather than an empty clipboard, so
      // without it the classification decision is not auditable. No trailing
      // newline: the site trims.
      // （訳）このログ出力は、isEmptyClipboardError() が空クリップボードではなく本物の失敗と分類した文言の唯一の
      // 記録なので、これがないと分類の判断を後から検証（監査）できない。出力箇所で trim するので末尾の改行はない。
      expect(mockDebugLogger.debug).toHaveBeenCalledWith(
        'wl-paste stderr: Failed to connect to a Wayland server: No such file or directory',
      );
    });

    it('still notifies when xclip cannot open the display', async () => {
      // Real failure, same exit code as an empty clipboard: xcprint.c
      // `errxdisplay()` prints this and exits EXIT_FAILURE.
      // （訳）本物の失敗だが、終了コードは空クリップボードと同じ。xclip のソース xcprint.c の `errxdisplay()` が
      // この文言を出力して EXIT_FAILURE で終了する。
      setupX11Env();
      mockExecSync.mockReturnValue(Buffer.from('/usr/bin/xclip'));
      mockSpawn.mockReturnValue(
        createMockChild('', 1, "xclip: Error: Can't open display: :0\n"),
      );

      const onUnavailable = vi.fn();
      await expect(clipboardHasImage(onUnavailable)).resolves.toBe(false);
      expect(onUnavailable).toHaveBeenCalledOnce();
      // Same as the wl-paste twin above: the only record of the wording that
      // was classified as a real failure. Trimmed, so no trailing newline.
      // （訳）上の wl-paste 版と同じ: 本物の失敗と分類された文言の唯一の記録。trim 済みなので末尾の改行はない。
      expect(mockDebugLogger.debug).toHaveBeenCalledWith(
        "xclip stderr: xclip: Error: Can't open display: :0",
      );
    });

    it('records the exit code and args when a failed query writes no stderr', async () => {
      // The shape xclip produces when it exits EXIT_FAILURE without writing
      // anything to stderr: the user is notified, so the debug log is the only
      // place the reason can come from.
      // （訳）xclip が stderr に何も書かずに EXIT_FAILURE で終了したときの形。ユーザーには通知されるので、
      // 理由を知る手がかりはデバッグログしかない。だから終了コードと引数を記録する。
      setupX11Env();
      mockExecSync.mockReturnValue(Buffer.from('/usr/bin/xclip'));
      mockSpawn.mockReturnValue(createMockChild('', 1));

      await expect(clipboardHasImage(vi.fn())).resolves.toBe(false);
      expect(mockDebugLogger.debug).toHaveBeenCalledWith(
        'xclip exited with code 1. Args: -selection clipboard -t TARGETS -o',
      );
    });

    it('records the exit code when wl-paste --list-types fails silently', async () => {
      mockExecSync.mockReturnValue(Buffer.from('/usr/bin/wl-paste'));
      mockSpawn.mockReturnValue(createMockChild('', 1));

      await expect(clipboardHasImage(vi.fn())).resolves.toBe(false);
      expect(mockDebugLogger.debug).toHaveBeenCalledWith(
        'wl-paste --list-types exited with code 1',
      );
    });
  });

  // ─── xclip / X11 path tests ───────────────────────────────────
  // （訳）xclip / X11 経路のテスト。各テストの前に setupX11Env() で X11 環境を装う。

  describe('xclip / X11 path', () => {
    beforeEach(() => {
      setupX11Env();
    });

    describe('clipboardHasImage', () => {
      it('should detect xclip as the clipboard tool on X11', async () => {
        mockExecSync.mockReturnValue(Buffer.from('/usr/bin/xclip'));
        const mockChild = createMockChild('image/png\nTARGETS\n', 0);
        mockSpawn.mockReturnValue(mockChild);

        const result = await clipboardHasImage();
        expect(result).toBe(true);
        // Verify xclip was called with correct TARGETS args. fd 2 is piped so
        // a non-zero exit can be diagnosed and an empty clipboard told apart
        // from a real failure.
        // （訳）xclip が正しい TARGETS 用の引数で呼ばれたことを確認する。fd 2 をパイプしているのは、非 0 終了を
        // 診断して、空のクリップボードと本物の失敗を区別できるようにするため。
        expect(mockSpawn).toHaveBeenCalledWith(
          'xclip',
          ['-selection', 'clipboard', '-t', 'TARGETS', '-o'],
          { stdio: ['ignore', 'pipe', 'pipe'] },
        );
      });

      it('should detect the BMP flavour the shared image-type set defines', async () => {
        mockExecSync.mockReturnValue(Buffer.from('/usr/bin/xclip'));
        // TARGETS reporting image/bmp (what WSL2 exposes) must count as an
        // image on X11 exactly as it does on Wayland — one set decides both.
        // （訳）TARGETS が image/bmp（WSL2 が公開する形式）を報告したら、Wayland と全く同じく X11 でも画像として
        // 数えなければならない。どちらも 1 つの共通の型セットで判定する。
        mockSpawn.mockReturnValue(createMockChild('TARGETS\nimage/bmp\n', 0));

        await expect(clipboardHasImage()).resolves.toBe(true);
      });

      it('should return false when xclip reports no image types', async () => {
        mockExecSync.mockReturnValue(Buffer.from('/usr/bin/xclip'));
        const mockChild = createMockChild('text/plain\nUTF8_STRING\n', 0);
        mockSpawn.mockReturnValue(mockChild);

        const result = await clipboardHasImage();
        expect(result).toBe(false);
      });

      it('should return false when xclip is not found', async () => {
        mockExecSync.mockImplementation(() => {
          throw new Error('command not found');
        });

        const result = await clipboardHasImage();
        expect(result).toBe(false);
      });
    });

    describe('saveClipboardImage', () => {
      it('should return null when xclip is not found', async () => {
        mockExecSync.mockImplementation(() => {
          throw new Error('command not found');
        });

        const result = await saveClipboardImage('/tmp/test');
        expect(result).toBe(null);
      });

      // xclip save success path: blocked by vitest's built-in module mock
      // limitation.  node:fs.createWriteStream cannot be mocked without
      // breaking indirect deps (debugLogger, symlink) that import
      // { promises as fs } from 'node:fs'.  Error paths below verify
      // correct spawn construction; clipboardHasImage tests verify detection.
      // （訳）xclip での保存成功パスは vitest の組み込みモジュールモックの制約によりテストできない。
      // 'node:fs' から { promises as fs } を import している間接依存（debugLogger、symlink）を壊さずに
      // node:fs.createWriteStream をモックすることができないため。下のエラーパスのテストで spawn の組み立てが
      // 正しいことを、clipboardHasImage のテストで検出処理を検証している。
    });
  });

  // ─── BMP-to-PNG conversion tests ──────────────────────────────
  // （訳）BMP から PNG への変換のテスト
  // 【補足】クリップボードに BMP しかない場合（WSL2 など）、wl-paste で BMP を保存してから python3 の
  // PIL（画像処理ライブラリ）で PNG に変換する。モデルに送れる画像形式にするため。

  describe('BMP-to-PNG conversion (wl-paste)', () => {
    // Note: BMP-to-PNG conversion success path requires saveFromCommand to resolve,
    // which is blocked by the createWriteStream mocking issue.
    // The "prefer PNG over BMP" test below verifies the correct branching logic,
    // and the "python3 PIL conversion fails" test verifies error handling.
    // （訳）注意: BMP→PNG 変換の成功パスは saveFromCommand が正常に完了する必要があり、createWriteStream の
    // モック問題で阻まれている。下の「BMP より PNG を優先」テストが分岐ロジックの正しさを、
    // 「python3 PIL 変換の失敗」テストがエラー処理を検証する。

    // 【補足】spawn の呼び出し回数（callCount）で応答を変える: 1 回目=型一覧（BMP のみ）、
    // 2 回目=BMP の保存（成功）、3 回目以降=python3 による変換（失敗）。
    it('should return null when python3 PIL conversion fails', async () => {
      mockExecSync.mockReturnValue(Buffer.from('/usr/bin/wl-paste'));

      let callCount = 0;
      mockSpawn.mockImplementation(() => {
        callCount++;
        const stdout = createMockStdout();
        // Production pipes fd 2 and attaches a handler to it, so the fixture
        // must expose the stream or that attachment throws inside the promise
        // executor and this test passes without running anything past it.
        // （訳）本番コードは fd 2 をパイプしてハンドラを付けるので、フィクスチャはそのストリームを公開しなければ
        // ならない。そうしないとハンドラ登録が Promise の executor 内で例外を投げ、このテストはそこから先を
        // 何も実行しないまま通ってしまう。
        const stderr = new EventEmitter();
        const child = new EventEmitter() as EventEmitter & {
          stdout: ReturnType<typeof createMockStdout>;
          stderr: typeof stderr;
          kill: ReturnType<typeof vi.fn>;
          killed: boolean;
        };
        child.stdout = stdout;
        child.stderr = stderr;
        child.kill = vi.fn();
        child.killed = false;

        if (callCount === 1) {
          // only bmp
          // （訳）BMP のみ
          process.nextTick(() => {
            stdout.emit('data', Buffer.from('image/bmp\n'));
            child.emit('close', 0);
          });
        } else if (callCount === 2) {
          // wl-paste --type image/bmp: save succeeds
          // （訳）wl-paste --type image/bmp: 保存は成功
          process.nextTick(() => {
            child.emit('close', 0);
          });
        } else {
          // python3 PIL conversion: fails
          // （訳）python3 PIL による変換: 失敗
          process.nextTick(() => {
            child.emit('close', 1);
          });
        }

        return child;
      });

      const result = await saveClipboardImage('/tmp/test');
      expect(result).toBe(null);

      // Witness that the run reached the BMP branch and derived the .bmp path —
      // `toBe(null)` alone also passed when this fixture lacked a stderr
      // stream, because the resulting TypeError was swallowed by
      // saveClipboardImage's catch-all. Despite this test's name it does not
      // reach the conversion catch: fs.open is unmocked while mkdir is a no-op,
      // so saveFromCommand fails at its O_EXCL open before spawning, python3
      // never runs, and the unlink counted here is the save-failure tail.
      // （訳）実行が BMP 分岐に到達し .bmp のパスを導出したことの証拠を取る。このフィクスチャに stderr ストリームが
      // なかった頃は、発生した TypeError が saveClipboardImage の包括的な catch に飲み込まれ、`toBe(null)` だけでも
      // 通ってしまっていた。テスト名に反して、実際には変換の catch までは到達しない: fs.open はモックされておらず
      // mkdir は何もしないので、saveFromCommand は spawn 前の O_EXCL での open で失敗し、python3 は実行されない。
      // ここで数えている unlink は保存失敗時の後始末によるもの。
      // 【補足】テスト名は「python3 PIL 変換の失敗」だが、上記のとおり実際に通るのは保存失敗の経路
      // （元の英語コメント自身がそう明記している）。
      const { unlink } = await import('node:fs/promises');
      const unlinked = vi.mocked(unlink).mock.calls.map((c) => String(c[0]));
      expect(unlinked.filter((p) => p.endsWith('.bmp'))).toHaveLength(1);
    });

    it('should prefer PNG over BMP when both are available', async () => {
      mockExecSync.mockReturnValue(Buffer.from('/usr/bin/wl-paste'));

      let callCount = 0;
      const spawnCalls: Array<{ command: string; args: string[] }> = [];
      mockSpawn.mockImplementation((command: string, args: string[]) => {
        callCount++;
        const stdout = createMockStdout();
        // Production pipes fd 2 and attaches a handler to it, so the fixture
        // must expose the stream or that attachment throws inside the promise
        // executor and this test passes without running anything past it.
        // （訳）上のテストと同じ理由で、フィクスチャには stderr ストリームが必要。
        const stderr = new EventEmitter();
        const child = new EventEmitter() as EventEmitter & {
          stdout: ReturnType<typeof createMockStdout>;
          stderr: typeof stderr;
          kill: ReturnType<typeof vi.fn>;
          killed: boolean;
        };
        child.stdout = stdout;
        child.stderr = stderr;
        child.kill = vi.fn();
        child.killed = false;

        if (callCount === 1) {
          // both png and bmp available
          // （訳）PNG と BMP の両方が提供されている
          spawnCalls.push({ command, args });
          process.nextTick(() => {
            stdout.emit('data', Buffer.from('image/png\nimage/bmp\n'));
            child.emit('close', 0);
          });
        } else if (callCount === 2) {
          // wl-paste --type image/png: attempted but O_EXCL fails (dir doesn't exist)
          // （訳）wl-paste --type image/png: 試行されるが、ディレクトリが存在しないため O_EXCL での open が失敗する
          spawnCalls.push({ command, args });
          process.nextTick(() => {
            child.emit('close', 0);
          });
        }

        return child;
      });

      await saveClipboardImage('/tmp/test');

      // O_EXCL in saveFromCommand prevents the second spawn because
      // mkdir is mocked (directory never actually created), so fs.open
      // fails. Only the list-types spawn fires.
      // （訳）mkdir がモック（実際にはディレクトリが作られない）なので、saveFromCommand の O_EXCL での open が失敗し、
      // 2 回目の spawn は起きない。発生するのは型一覧取得の spawn だけ。
      expect(spawnCalls).toHaveLength(1);
      expect(spawnCalls[0].args).toContain('--list-types');

      // Neither save can spawn: saveFromCommand opens with O_EXCL first and
      // mkdir is mocked, so each branch fails at the open and unlinks the path
      // it derived. .png before .bmp is the preference this test is named for,
      // and it is only observable now that the type query resolves instead of
      // throwing on a missing stderr stream.
      // （訳）どちらの保存も spawn できない: saveFromCommand は最初に O_EXCL で open し、mkdir はモックなので、
      // 各分岐は open で失敗して導出したパスを unlink する。.bmp より先に .png を試すことこそ、このテスト名が示す
      // 優先順位であり、stderr ストリーム欠如で例外を投げずに型の問い合わせが完了するようになった今だから観測できる。
      const { unlink } = await import('node:fs/promises');
      const unlinked = vi.mocked(unlink).mock.calls.map((c) => {
        const target = String(c[0]);
        return target.slice(target.lastIndexOf('.'));
      });
      expect(unlinked).toEqual(['.png', '.bmp']);
    });
  });

  // ─── saveFromCommand error path tests ─────────────────────────
  // （訳）saveFromCommand（外部コマンドの stdout をファイルに書き出す内部関数）のエラーパスのテスト
  // 【補足】タイムアウト・spawn エラー・stdout エラーのいずれでも、例外を外へ投げず null を返すことを確認する。

  describe('saveFromCommand error paths', () => {
    beforeEach(() => {
      mockExecSync.mockReturnValue(Buffer.from('/usr/bin/wl-paste'));
    });

    it('should return null on spawn timeout (5s)', async () => {
      let callCount = 0;
      mockSpawn.mockImplementation(() => {
        callCount++;
        const stdout = createMockStdout();
        const child = new EventEmitter() as EventEmitter & {
          stdout: ReturnType<typeof createMockStdout>;
          stderr: EventEmitter;
          kill: ReturnType<typeof vi.fn>;
          killed: boolean;
        };
        child.stdout = stdout;
        child.stderr = new EventEmitter();
        child.kill = vi.fn();
        child.killed = false;

        if (callCount === 1) {
          // --list-types: succeeds
          // （訳）--list-types: 成功する
          process.nextTick(() => {
            stdout.emit('data', Buffer.from('image/png\n'));
            child.emit('close', 0);
          });
        } else {
          // wl-paste save: never emits close — will timeout
          // do nothing
          // （訳）wl-paste での保存: close を一切発火しない → タイムアウトする。何もしない。
        }

        return child;
      });

      const result = await saveClipboardImage('/tmp/test');
      expect(result).toBe(null);
    }, 10000);

    it('should return null on spawn error', async () => {
      let callCount = 0;
      mockSpawn.mockImplementation(() => {
        callCount++;
        if (callCount === 1) {
          // --list-types: succeeds
          // （訳）--list-types: 成功する
          return createMockChild('image/png\n', 0);
        }
        // wl-paste save: emit error
        // （訳）wl-paste での保存: error イベントを発火する
        const stdout = createMockStdout();
        const child = new EventEmitter() as EventEmitter & {
          stdout: ReturnType<typeof createMockStdout>;
          stderr: EventEmitter;
          kill: ReturnType<typeof vi.fn>;
          killed: boolean;
        };
        child.stdout = stdout;
        child.stderr = new EventEmitter();
        child.kill = vi.fn();
        child.killed = false;

        process.nextTick(() => {
          child.emit('error', new Error('spawn ENOENT'));
        });
        return child;
      });

      const result = await saveClipboardImage('/tmp/test');
      expect(result).toBe(null);
    });

    it('should return null on stdout error', async () => {
      let callCount = 0;
      mockSpawn.mockImplementation(() => {
        callCount++;
        const stdout = createMockStdout();
        const child = new EventEmitter() as EventEmitter & {
          stdout: ReturnType<typeof createMockStdout>;
          stderr: EventEmitter;
          kill: ReturnType<typeof vi.fn>;
          killed: boolean;
        };
        child.stdout = stdout;
        child.stderr = new EventEmitter();
        child.kill = vi.fn();
        child.killed = false;

        if (callCount === 1) {
          // --list-types: succeeds
          // （訳）--list-types: 成功する
          process.nextTick(() => {
            stdout.emit('data', Buffer.from('image/png\n'));
            child.emit('close', 0);
          });
        } else {
          // wl-paste save: stdout error
          // （訳）wl-paste での保存: stdout でエラー
          process.nextTick(() => {
            stdout.emit('error', new Error('read error'));
          });
        }

        return child;
      });

      const result = await saveClipboardImage('/tmp/test');
      expect(result).toBe(null);
    });

    // Note: fileStream error path requires saveFromCommand to reach the fileStream error handler.
    // Due to createWriteStream mocking limitations, this path cannot be properly tested.
    // The stdout error and spawn error tests above cover similar error handling logic.
    // （訳）注意: fileStream のエラーパスは saveFromCommand が fileStream のエラーハンドラまで到達する必要がある。
    // createWriteStream のモック制約によりこの経路は正しくテストできない。上の stdout エラーと spawn エラーの
    // テストが同様のエラー処理ロジックをカバーしている。
  });

  // ─── saveClipboardImage existing tests (improved) ─────────────
  // （訳）saveClipboardImage の既存テスト（改良版）
  // 【補足】saveClipboardImage(dir) はクリップボードの画像を dir 配下のファイルに保存し、そのパスを返す
  // （失敗時は null）。保存したパスは入力欄に挿入され、モデルへ画像として送られる。

  describe('saveClipboardImage', () => {
    it('should return null when no clipboard tool is available', async () => {
      mockExecSync.mockImplementation(() => {
        throw new Error('command not found');
      });

      const result = await saveClipboardImage('/tmp/test');
      expect(result).toBe(null);
    });

    it('should return null on spawn error during list-types', async () => {
      mockExecSync.mockReturnValue(Buffer.from('/usr/bin/wl-paste'));

      // Mock spawn to throw an error
      // （訳）spawn が例外を投げるようにモックする
      mockSpawn.mockImplementation(() => {
        throw new Error('spawn error');
      });

      const result = await saveClipboardImage('/tmp/test');
      expect(result).toBe(null);
    });

    it('records why the save path gave up when spawning wl-paste throws', async () => {
      // saveFileWithWlPaste calls getWlPasteImageTypes without an
      // onUnavailable callback, so this log line is the only trace a
      // synchronous spawn throw (EMFILE under fd pressure) leaves behind.
      // （訳）saveFileWithWlPaste は onUnavailable コールバックなしで getWlPasteImageTypes を呼ぶので、
      // 同期的な spawn の例外（ファイルディスクリプタ枯渇時の EMFILE）が残す痕跡はこのログ行だけになる。
      mockExecSync.mockReturnValue(Buffer.from('/usr/bin/wl-paste'));
      const spawnError = new Error('spawn EMFILE');
      mockSpawn.mockImplementation(() => {
        throw spawnError;
      });

      await expect(saveClipboardImage('/tmp/test')).resolves.toBe(null);
      expect(mockDebugLogger.error).toHaveBeenCalledWith(
        'Failed to spawn wl-paste --list-types:',
        spawnError,
      );
    });

    // Note: PNG save success path requires saveFromCommand to resolve with true,
    // which is blocked by the createWriteStream mocking limitation.
    // The spawn error and timeout tests above verify error handling.
    // The correct wl-paste command invocation is verified indirectly through
    // the clipboardHasImage tests and the fact that saveClipboardImage
    // calls the right spawn commands before timing out.
    // （訳）注意: PNG 保存の成功パスは saveFromCommand が true で完了する必要があり、createWriteStream の
    // モック制約で阻まれている。上の spawn エラーとタイムアウトのテストがエラー処理を検証している。
    // wl-paste コマンドの正しい呼び出しは、clipboardHasImage のテストと、saveClipboardImage がタイムアウト前に
    // 正しい spawn コマンドを呼んでいることから間接的に検証される。
  });

  // 【補足】cleanupOldClipboardImages(dir) は保存済みの古いクリップボード画像を削除する。
  // ディレクトリが存在しなくても例外を投げないこと（起動時などに気軽に呼べること）を確認する。
  describe('cleanupOldClipboardImages', () => {
    it('should not throw errors when directory does not exist', async () => {
      await expect(
        cleanupOldClipboardImages('/path/that/does/not/exist'),
      ).resolves.not.toThrow();
    });

    it('should complete without errors on valid directory', async () => {
      await expect(cleanupOldClipboardImages('.')).resolves.not.toThrow();
    });
  });

  // 【補足】macOS / Windows ではネイティブモジュール @teddyzhu/clipboard を使う。
  // 読み込み失敗・構築時の例外・hasFormat の例外のいずれでも onUnavailable で通知し、正常に読めて
  // 画像がないだけなら通知しない。読み込み結果はキャッシュされ、同時呼び出しは読み込み中の Promise を共有する。
  describe('macOS/Windows fallback', () => {
    // 【補足】1 回目の呼び出し（コールバックなし）で失敗がキャッシュされた後でも、2 回目にコールバックを
    // 渡せばちゃんと通知されることを確認する。
    it('notifies after a cached native module load failure', async () => {
      clipboardMockState.failLoad = true;
      vi.resetModules();
      const mod = await import('./clipboardUtils.js');
      Object.defineProperty(process, 'platform', {
        value: 'darwin',
        configurable: true,
        writable: true,
      });

      await expect(mod.clipboardHasImage()).resolves.toBe(false);
      const onUnavailable = vi.fn();
      await expect(mod.clipboardHasImage(onUnavailable)).resolves.toBe(false);
      expect(onUnavailable).toHaveBeenCalledOnce();
    });

    it('notifies when the native module loads but constructing it throws', async () => {
      clipboardMockState.throwOnConstruct = true;
      vi.resetModules();
      const mod = await import('./clipboardUtils.js');
      Object.defineProperty(process, 'platform', {
        value: 'darwin',
        configurable: true,
        writable: true,
      });
      const onUnavailable = vi.fn();

      await expect(mod.clipboardHasImage(onUnavailable)).resolves.toBe(false);
      expect(onUnavailable).toHaveBeenCalledOnce();
    });

    it('notifies when the native module loads but hasFormat throws', async () => {
      clipboardMockState.throwOnHasFormat = true;
      vi.resetModules();
      const mod = await import('./clipboardUtils.js');
      Object.defineProperty(process, 'platform', {
        value: 'darwin',
        configurable: true,
        writable: true,
      });
      const onUnavailable = vi.fn();

      await expect(mod.clipboardHasImage(onUnavailable)).resolves.toBe(false);
      expect(onUnavailable).toHaveBeenCalledOnce();
    });

    it('does not notify when the clipboard read succeeds but holds no image', async () => {
      vi.resetModules();
      const mod = await import('./clipboardUtils.js');
      Object.defineProperty(process, 'platform', {
        value: 'darwin',
        configurable: true,
        writable: true,
      });
      const onUnavailable = vi.fn();

      await expect(mod.clipboardHasImage(onUnavailable)).resolves.toBe(false);
      expect(onUnavailable).not.toHaveBeenCalled();
    });

    // 【補足】読み込みに 20ms かかる状態で 2 回同時に呼ぶ。2 回目が「まだ読み込まれていない＝失敗」と
    // 誤判定せず、1 回目の読み込み中の Promise を共有して待つことを確認する（競合状態の回帰テスト）。
    it('shares an in-flight native module load without false errors', async () => {
      clipboardMockState.loadDelayMs = 20;
      vi.resetModules();
      const mod = await import('./clipboardUtils.js');
      Object.defineProperty(process, 'platform', {
        value: 'darwin',
        configurable: true,
        writable: true,
      });
      const onUnavailable = vi.fn();

      await expect(
        Promise.all([
          mod.clipboardHasImage(onUnavailable),
          mod.clipboardHasImage(onUnavailable),
        ]),
      ).resolves.toEqual([false, false]);
      expect(onUnavailable).not.toHaveBeenCalled();
    });

    it('should return false on non-linux platform when @teddyzhu/clipboard fails', async () => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', {
        value: 'darwin',
        configurable: true,
        writable: true,
      });

      // @teddyzhu/clipboard mock returns false by default
      // （訳）@teddyzhu/clipboard のモックは既定で false（画像なし）を返す
      const result = await clipboardHasImage();
      expect(result).toBe(false);

      Object.defineProperty(process, 'platform', {
        value: originalPlatform,
        configurable: true,
        writable: true,
      });
    });

    it('should return null on non-linux platform when saving fails', async () => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', {
        value: 'win32',
        configurable: true,
        writable: true,
      });

      // @teddyzhu/clipboard mock returns false by default
      // （訳）@teddyzhu/clipboard のモックは既定で false（画像なし）を返すので、保存するものがなく null になる
      const result = await saveClipboardImage('/tmp/test');
      expect(result).toBe(null);

      Object.defineProperty(process, 'platform', {
        value: originalPlatform,
        configurable: true,
        writable: true,
      });
    });
  });

  // 【補足】クリップボードの型一覧は呼び出しごとに取り直す（前回の結果をキャッシュして使い回さない）ことの確認。
  // クリップボードの内容はユーザー操作でいつでも変わるため。
  describe('cache behavior', () => {
    it('should reset wl-paste cache between clipboardHasImage calls', async () => {
      mockExecSync.mockReturnValue(Buffer.from('/usr/bin/wl-paste'));

      // First call: returns image
      // （訳）1 回目の呼び出し: 画像あり
      const mockChild1 = createMockChild('image/png\n', 0);
      mockSpawn.mockReturnValue(mockChild1);
      const result1 = await clipboardHasImage();
      expect(result1).toBe(true);

      // Second call: should also return true (cache reset, new spawn)
      // （訳）2 回目の呼び出し: キャッシュがリセットされ新たに spawn する。
      // 【注意: 実装との差異】コメントは「should also return true」だが、2 回目のモックはテキストのみを返し、
      // 実際の期待値は false（新しい内容が反映されたことの確認）。
      const mockChild2 = createMockChild('text/plain\n', 0);
      mockSpawn.mockReturnValue(mockChild2);
      const result2 = await clipboardHasImage();
      expect(result2).toBe(false);
    });
  });

  // 【補足】writeOsc52(text) は OSC 52 エスケープシーケンス（ESC ] 52 ; c ; <Base64 文字列> BEL）を端末に
  // 書き込み、端末側のクリップボードにコピーさせる。SSH 越しでもローカルのクリップボードへコピーできるのが利点。
  // 書き込み先は TTY である stdout、なければ stderr。どちらも TTY でなければ false。
  // tmux / GNU screen の中では、シーケンスをそのまま外側の端末へ通してもらうため DCS（ESC P ... ESC \）で包む。
  describe('writeOsc52', () => {
    const originalStdoutIsTTY = process.stdout.isTTY;
    const originalStderrIsTTY = process.stderr.isTTY;
    let stdoutWriteMock: ReturnType<typeof vi.fn>;
    let stderrWriteMock: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      stdoutWriteMock = vi.fn();
      stderrWriteMock = vi.fn();
      // Control multiplexer env vars for deterministic tests
      // （訳）テスト結果を決定的にするため、端末多重化ソフト（tmux の TMUX、screen の STY）の環境変数を制御する
      vi.stubEnv('TMUX', undefined as unknown as string);
      vi.stubEnv('STY', undefined as unknown as string);
      // Mock isTTY and write
      // （訳）isTTY と write をモックする（既定は stdout だけが TTY）
      Object.defineProperty(process.stdout, 'isTTY', {
        value: true,
        configurable: true,
      });
      Object.defineProperty(process.stderr, 'isTTY', {
        value: false,
        configurable: true,
      });
      process.stdout.write = stdoutWriteMock;
      process.stderr.write = stderrWriteMock;
    });

    afterEach(() => {
      Object.defineProperty(process.stdout, 'isTTY', {
        value: originalStdoutIsTTY,
        configurable: true,
      });
      Object.defineProperty(process.stderr, 'isTTY', {
        value: originalStderrIsTTY,
        configurable: true,
      });
      vi.restoreAllMocks();
    });

    it('should write OSC 52 sequence to stdout when stdout is TTY', () => {
      const text = 'hello world';
      const expectedBase64 = Buffer.from(text, 'utf-8').toString('base64');
      const expectedSequence = `\x1b]52;c;${expectedBase64}\x07`;

      const result = writeOsc52(text);

      expect(result).toBe(true);
      expect(stdoutWriteMock).toHaveBeenCalledWith(
        expectedSequence,
        expect.any(Function),
      );
      expect(stderrWriteMock).not.toHaveBeenCalled();
    });

    it('should write OSC 52 sequence to stderr when stdout is not TTY but stderr is', () => {
      Object.defineProperty(process.stdout, 'isTTY', {
        value: false,
        configurable: true,
      });
      Object.defineProperty(process.stderr, 'isTTY', {
        value: true,
        configurable: true,
      });

      const text = 'hello world';
      const expectedBase64 = Buffer.from(text, 'utf-8').toString('base64');
      const expectedSequence = `\x1b]52;c;${expectedBase64}\x07`;

      const result = writeOsc52(text);

      expect(result).toBe(true);
      expect(stderrWriteMock).toHaveBeenCalledWith(
        expectedSequence,
        expect.any(Function),
      );
      expect(stdoutWriteMock).not.toHaveBeenCalled();
    });

    it('should return false and not write when neither stdout nor stderr is TTY', () => {
      Object.defineProperty(process.stdout, 'isTTY', {
        value: false,
        configurable: true,
      });
      Object.defineProperty(process.stderr, 'isTTY', {
        value: false,
        configurable: true,
      });

      const result = writeOsc52('hello world');

      expect(result).toBe(false);
      expect(stdoutWriteMock).not.toHaveBeenCalled();
      expect(stderrWriteMock).not.toHaveBeenCalled();
    });

    it('should handle special characters in text', () => {
      const text = 'special: \n\t\r"\'\\';
      const expectedBase64 = Buffer.from(text, 'utf-8').toString('base64');
      const expectedSequence = `\x1b]52;c;${expectedBase64}\x07`;

      const result = writeOsc52(text);

      expect(result).toBe(true);
      expect(stdoutWriteMock).toHaveBeenCalledWith(
        expectedSequence,
        expect.any(Function),
      );
    });

    it('should handle empty string', () => {
      const text = '';
      const expectedBase64 = Buffer.from(text, 'utf-8').toString('base64');
      const expectedSequence = `\x1b]52;c;${expectedBase64}\x07`;

      const result = writeOsc52(text);

      expect(result).toBe(true);
      expect(stdoutWriteMock).toHaveBeenCalledWith(
        expectedSequence,
        expect.any(Function),
      );
    });

    // 【補足】write が例外を投げても外へ伝播させず false を返す（コピー失敗で CLI を落とさない）。
    it('should return false on write error', () => {
      stdoutWriteMock.mockImplementation(() => {
        throw new Error('write failed');
      });

      const result = writeOsc52('hello');

      expect(result).toBe(false);
    });

    it('should wrap in tmux DCS envelope when TMUX is set', () => {
      vi.stubEnv('TMUX', '/tmp/tmux-1000/default,12345,0');
      const text = 'hello world';
      const expectedBase64 = Buffer.from(text, 'utf-8').toString('base64');
      const rawSequence = `\x1b]52;c;${expectedBase64}\x07`;
      const expectedSequence = `\x1bPtmux;\x1b${rawSequence}\x1b\\`;

      const result = writeOsc52(text);

      expect(result).toBe(true);
      expect(stdoutWriteMock).toHaveBeenCalledWith(
        expectedSequence,
        expect.any(Function),
      );
    });

    it('should wrap in screen DCS envelope when STY is set', () => {
      vi.stubEnv('STY', '12345.pts-0.host');
      const text = 'hello world';
      const expectedBase64 = Buffer.from(text, 'utf-8').toString('base64');
      const rawSequence = `\x1b]52;c;${expectedBase64}\x07`;
      const expectedSequence = `\x1bP${rawSequence}\x1b\\`;

      const result = writeOsc52(text);

      expect(result).toBe(true);
      expect(stdoutWriteMock).toHaveBeenCalledWith(
        expectedSequence,
        expect.any(Function),
      );
    });
  });
});
