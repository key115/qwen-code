/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// 【補足】このファイルの役割: 本番の bin エントリ scripts/cli-entry.js（npm でインストールした
// `qwen` コマンドが最初に実行するラッパー）を検証するテスト。cli-entry.js は次を担う:
//   - POSIX + Node では gc を有効化して dist/cli.js を同一プロセスで import、Windows や Bun では
//     `--expose-gc` 付きの子プロセスとして起動する（メモリ逼迫時の global.gc() のため）
//   - 環境変数 QWEN_CODE_CLI（自分自身のパス）、QWEN_CODE_STARTUP_VERSION（起動時の版）、
//     NODE_COMPILE_CACHE（V8 のコンパイルキャッシュ）を設定して子プロセスへ引き継ぐ
//   - 管理された自動更新で子が終了コード 44 を返したら、ランチャー（QWEN_CODE_LAUNCHER_PATH）
//     経由で新しい版を再起動（relaunch）する
//   - 子プロセスの起動失敗を黙って終了せず、原因を stderr に出して終了コード 126 で終わる
// cli-entry.js はトップレベルで即座に処理を実行するスクリプトなので、各テストは
// `import('../cli-entry.js?<一意な文字列>')` で毎回読み込み直して実行させている
// （クエリ文字列でモジュールキャッシュを回避する手法 + vi.resetModules()）。

// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価される値を作る仕組み。
// vi.mock() はファイル先頭へ巻き上げ（hoist）られるため、普通の const ではまだ未定義になる。
// ここで作ったモック関数を各テストで差し替えて、子プロセス起動・ファイル存在確認・
// ホームディレクトリ等の振る舞いを制御する。
const {
  spawnSyncMock,
  existsSyncMock,
  homedirMock,
  tmpdirMock,
  enableCompileCacheMock,
} = vi.hoisted(() => ({
  spawnSyncMock: vi.fn(() => ({ status: 0, signal: null })),
  existsSyncMock: vi.fn(() => false),
  homedirMock: vi.fn(() => '/home/test-user'),
  tmpdirMock: vi.fn(() => '/tmp'),
  enableCompileCacheMock: vi.fn(() => ({
    status: 1,
    directory: '/tmp/node-compile-cache',
  })),
}));

// 【補足】子プロセス起動（spawnSync）をモック化し、本物の CLI を起動しないようにする。
// 既定は「終了コード 0 で正常終了」。
vi.mock('node:child_process', () => ({
  spawnSync: spawnSyncMock,
}));

// 【補足】fs は本物を土台に一部だけ差し替える（importOriginal で元のモジュールを取得）。
// readFileSync は package.json の読み込みを想定し、版 '0.0.0-test' を返す。
vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal()),
  existsSync: existsSyncMock,
  realpathSync: vi.fn((p) => p),
  readFileSync: vi.fn(() => JSON.stringify({ version: '0.0.0-test' })),
}));

vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal()),
  homedir: homedirMock,
  tmpdir: tmpdirMock,
}));

// Mocked so the launcher never enables a real compile cache in the test worker.
// ランチャーがテストワーカー内で本物のコンパイルキャッシュを有効化しないようにモック化している。
// 【補足】status 1 = ENABLED（有効化成功）として、キャッシュディレクトリを返す。
vi.mock('node:module', () => ({
  default: {
    enableCompileCache: enableCompileCacheMock,
    constants: { compileCacheStatus: { ENABLED: 1, ALREADY_ENABLED: 2 } },
  },
}));

// 【補足】Windows のバックスラッシュ区切りを / に揃えて比較するためのヘルパー。
const normalizePath = (path) => String(path).replaceAll('\\', '/');

describe('scripts/cli-entry.js production entry', () => {
  const originalArgv = process.argv;
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  let exitSpy;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    homedirMock.mockReturnValue('/home/test-user');
    tmpdirMock.mockReturnValue('/tmp');
    // Every import stamps these into the real process.env, and the pin's
    // bootstrap guard cannot tell two imports of this file apart — Vitest drops
    // the cache-buster query from import.meta.url — so a leftover pin would be
    // honoured as an inherited managed-version pin and its updateRoot would win
    // over the home this test is trying to observe. Each test here drives a
    // top-level invocation, which starts with neither.
    // import のたびにこれらの値が本物の process.env に書き込まれる。そしてピンの起動時ガードは
    // このファイルの 2 回の import を区別できない — Vitest は import.meta.url からキャッシュ回避用の
    // クエリを落とすため。そのため前のテストのピンが残っていると、継承された管理版ピンとして尊重され、
    // その updateRoot が、このテストで観察したいホームディレクトリより優先されてしまう。
    // ここでの各テストはトップレベルの起動を再現するので、どちらも無い状態から始める。
    delete process.env.QWEN_CODE_MANAGED_NPM_PIN;
    delete process.env.QWEN_CODE_MANAGED_NPM_ROOT;
    // A non-fast-path command on Windows, so the entry takes the spawnSync
    // branch (mocked) instead of importing the real dist/cli.js in-process.
    // Windows 上の、高速パス（fast path）ではないコマンドにする。そうするとエントリは本物の
    // dist/cli.js をプロセス内で import する代わりに spawnSync の分岐（モック済み）を通る。
    process.argv = ['node', 'scripts/cli-entry.js', 'review', 'check'];
    Object.defineProperty(process, 'platform', { value: 'win32' });
    // The entry exits after its child returns; the import must survive that.
    // エントリは子プロセスが戻ると process.exit する。import（＝テスト）がそれで終わらないようにする。
    // 【補足】vi.spyOn で process.exit を監視しつつ、実際には何もしない実装に差し替えている。
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined);
  });

  afterEach(() => {
    process.argv = originalArgv;
    Object.defineProperty(process, 'platform', originalPlatform);
    exitSpy.mockRestore();
  });

  it('stamps QWEN_CODE_CLI with its own path, overriding an inherited one', async () => {
    // The dev and start launchers had this pin; the production entry — the one
    // every npm install actually runs — did not, so a regression back to
    // honouring an inherited value would route installed review subprocesses to
    // an outer or stale CLI with every test green.
    // dev 用と start 用のランチャーにはこの上書きがあったが、本番エントリ — すべての npm インストールが
    // 実際に実行するもの — には無かった。そのため継承された値を尊重する実装に戻ってしまうと、
    // インストール済みの review サブプロセスが外側の（あるいは古い）CLI に送られ、
    // しかもテストは全部緑のまま、という事態になる。
    const inherited = process.env.QWEN_CODE_CLI;
    process.env.QWEN_CODE_CLI = '/somewhere/else/entirely/qwen';
    try {
      await import('../cli-entry.js?stamps-own-cli');
      expect(normalizePath(process.env.QWEN_CODE_CLI)).toMatch(
        /scripts\/cli-entry\.js$/,
      );
    } finally {
      if (inherited === undefined) delete process.env.QWEN_CODE_CLI;
      else process.env.QWEN_CODE_CLI = inherited;
    }
  });

  it('preserves the startup version in child review commands', async () => {
    const inherited = process.env.QWEN_CODE_STARTUP_VERSION;
    process.env.QWEN_CODE_STARTUP_VERSION = '0.21.3';
    try {
      await import('../cli-entry.js?stamps-version');
      expect(process.env.QWEN_CODE_STARTUP_VERSION).toBe('0.21.3');
      // And the value rides the spawned child's env — the hop that actually
      // reaches the submit handler — not merely the parent's copy.
      // さらにその値は、起動した子プロセスの env に乗っている — 実際に submit ハンドラーへ届くのは
      // その経路であり、親プロセス側のコピーだけでは不十分。
      // 【補足】mock.calls.at(-1)?.[2]?.env は「最後の spawnSync 呼び出しの第 3 引数（options）の env」。
      const spawnEnv = spawnSyncMock.mock.calls.at(-1)?.[2]?.env;
      expect(spawnEnv.QWEN_CODE_STARTUP_VERSION).toBe('0.21.3');
    } finally {
      if (inherited === undefined) delete process.env.QWEN_CODE_STARTUP_VERSION;
      else process.env.QWEN_CODE_STARTUP_VERSION = inherited;
    }
  });

  // 【補足】継承値が無い新規起動では、package.json（モックでは 0.0.0-test）の版を設定する。
  it('initializes the version for a fresh CLI process', async () => {
    const inherited = process.env.QWEN_CODE_STARTUP_VERSION;
    delete process.env.QWEN_CODE_STARTUP_VERSION;
    try {
      await import('../cli-entry.js?initializes-version');
      expect(process.env.QWEN_CODE_STARTUP_VERSION).toBe('0.0.0-test');
    } finally {
      if (inherited === undefined) delete process.env.QWEN_CODE_STARTUP_VERSION;
      else process.env.QWEN_CODE_STARTUP_VERSION = inherited;
    }
  });

  it('clears the startup version before a managed-update relaunch', async () => {
    // Behavioural, not source-text: the update child exits 44, and the
    // relaunch through the launcher must NOT inherit the old session's
    // stamp, so the new build stamps its own version.
    // ソース文字列ではなく振る舞いで検証する: 更新用の子プロセスは 44 で終了し、ランチャー経由の
    // 再起動は古いセッションの版の刻印（stamp）を継承してはならない。そうすれば新しいビルドが
    // 自分の版を刻印できる。
    const inherited = process.env.QWEN_CODE_STARTUP_VERSION;
    const inheritedShim = process.env.QWEN_CODE_LAUNCHER_PATH;
    process.env.QWEN_CODE_STARTUP_VERSION = '0.21.3';
    process.env.QWEN_CODE_LAUNCHER_PATH = '/opt/qwen-standalone/bin/qwen';
    existsSyncMock.mockImplementation(
      (p) => normalizePath(p) === '/opt/qwen-standalone/bin/qwen',
    );
    // Snapshot the env AT call time: the mock records the object by
    // reference, so asserting on it later would let a delete that happens
    // AFTER the spawn mutate the record and hide the regression.
    // env は「呼び出し時点」でスナップショットを取る: モックはオブジェクトを参照で記録するので、
    // 後でアサートすると、spawn の「後」に行われた delete が記録を書き換えて不具合を隠してしまう。
    // 【補足】1 回目の spawn は 44（更新完了 → 再起動要求）、2 回目（再起動）は 0 を返すよう設定。
    const spawnEnvs = [];
    const spawnImpl = spawnSyncMock.getMockImplementation();
    spawnSyncMock.mockImplementation((_cmd, _args, opts) => {
      spawnEnvs.push({ ...opts.env });
      return spawnEnvs.length === 1
        ? { status: 44, signal: null }
        : { status: 0, signal: null };
    });
    try {
      await import('../cli-entry.js?clears-version-on-relaunch');
      expect(spawnEnvs).toHaveLength(2);
      // The pre-update child inherits the session's stamp...
      // 更新前の子プロセスはセッションの刻印を継承する……
      expect(spawnEnvs[0].QWEN_CODE_STARTUP_VERSION).toBe('0.21.3');
      // ...and the post-update relaunch does not.
      // ……そして更新後の再起動は継承しない。
      expect('QWEN_CODE_STARTUP_VERSION' in spawnEnvs[1]).toBe(false);
    } finally {
      spawnSyncMock.mockImplementation(spawnImpl);
      existsSyncMock.mockImplementation(() => false);
      if (inherited === undefined) delete process.env.QWEN_CODE_STARTUP_VERSION;
      else process.env.QWEN_CODE_STARTUP_VERSION = inherited;
      if (inheritedShim === undefined)
        delete process.env.QWEN_CODE_LAUNCHER_PATH;
      else process.env.QWEN_CODE_LAUNCHER_PATH = inheritedShim;
    }
  });

  it('hands the post-update relaunch command line to cmd.exe verbatim', async () => {
    // #12687: the ""…"" idiom only reaches cmd intact when the spawn passes
    // windowsVerbatimArguments — otherwise Node's MSVCRT escaping rewrites
    // every embedded quote as \" and cmd /s rule 2 strips the line down to
    // a literal \"\"path\"\" program name, which is exactly the reporter's
    // error. The standalone Windows shim stamps an un-normalized
    // bin\..\bin launcher path, so the fixture carries one.
    // #12687: ""…"" という書き方は、spawn に windowsVerbatimArguments を渡したときだけ cmd に
    // そのまま届く。渡さないと Node の MSVCRT 方式のエスケープが埋め込まれた引用符をすべて \" に
    // 書き換え、cmd /s の規則 2 によって行が \"\"path\"\" という文字どおりのプログラム名に削られる。
    // これがまさに報告者のエラーだった。スタンドアロン版の Windows シムは正規化されていない
    // bin\..\bin 形式のランチャーパスを刻印するので、テストデータもそれを使う。
    const inheritedShim = process.env.QWEN_CODE_LAUNCHER_PATH;
    const launcher =
      'C:\\Users\\test\\AppData\\Local\\qwen-code\\qwen-code\\bin\\..\\bin\\qwen.cmd';
    process.env.QWEN_CODE_LAUNCHER_PATH = launcher;
    existsSyncMock.mockImplementation((p) => p === launcher);
    let spawnCount = 0;
    const spawnImpl = spawnSyncMock.getMockImplementation();
    spawnSyncMock.mockImplementation(() => {
      spawnCount += 1;
      return spawnCount === 1
        ? { status: 44, signal: null }
        : { status: 0, signal: null };
    });
    try {
      await import('../cli-entry.js?verbatim-cmd-relaunch');
      // First spawn is the managed-update child (exit 44), second is the
      // relaunch through the standalone shim. The interpreter mirrors the
      // production `process.env['ComSpec'] ?? 'cmd.exe'` so the assertion
      // also holds on a real Windows host, where ComSpec is always set.
      // 1 回目の spawn は管理更新の子プロセス（終了コード 44）、2 回目はスタンドアロンのシム経由の
      // 再起動。インタープリターは本番コードの `process.env['ComSpec'] ?? 'cmd.exe'` と同じにしており、
      // ComSpec が常に設定されている本物の Windows ホストでもアサーションが成り立つ。
      expect(spawnSyncMock).toHaveBeenCalledTimes(2);
      expect(spawnSyncMock).toHaveBeenLastCalledWith(
        process.env['ComSpec'] ?? 'cmd.exe',
        ['/d', '/s', '/c', `""${launcher}""`],
        expect.objectContaining({
          stdio: 'inherit',
          windowsVerbatimArguments: true,
        }),
      );
    } finally {
      spawnSyncMock.mockImplementation(spawnImpl);
      existsSyncMock.mockImplementation(() => false);
      if (inheritedShim === undefined)
        delete process.env.QWEN_CODE_LAUNCHER_PATH;
      else process.env.QWEN_CODE_LAUNCHER_PATH = inheritedShim;
    }
  });

  it('refuses a verbatim cmd relaunch when the launcher has cmd metacharacters', async () => {
    // windowsVerbatimArguments drops Node's escaping safety net, so a
    // launcher path containing cmd metacharacters would be re-tokenized
    // into extra commands. The update itself already landed at that point,
    // so the entry must skip the relaunch instead of spawning a malformed
    // command line.
    // windowsVerbatimArguments は Node のエスケープという安全網を外すので、cmd のメタ文字
    // （& | など）を含むランチャーパスは、追加のコマンドとして再分割されてしまう（コマンドインジェクション）。
    // その時点で更新自体は既に完了しているので、エントリは不正なコマンドラインを起動せず、
    // 再起動をスキップしなければならない（「次回の起動で反映」と案内する）。
    const inheritedShim = process.env.QWEN_CODE_LAUNCHER_PATH;
    const launcher = 'C:\\evil&whoami\\bin\\qwen.cmd';
    process.env.QWEN_CODE_LAUNCHER_PATH = launcher;
    existsSyncMock.mockImplementation((p) => p === launcher);
    let spawnCount = 0;
    const spawnImpl = spawnSyncMock.getMockImplementation();
    spawnSyncMock.mockImplementation(() => {
      spawnCount += 1;
      return spawnCount === 1
        ? { status: 44, signal: null }
        : { status: 0, signal: null };
    });
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    try {
      await import('../cli-entry.js?unsafe-cmd-launcher');
      // Only the managed-update child ran; no cmd.exe relaunch followed.
      // 実行されたのは管理更新の子プロセスだけで、cmd.exe による再起動は続かなかった。
      expect(spawnSyncMock).toHaveBeenCalledTimes(1);
      expect(stderrSpy).toHaveBeenCalledWith(
        expect.stringContaining('next run'),
      );
      expect(exitSpy).toHaveBeenCalledWith(0);
    } finally {
      stderrSpy.mockRestore();
      spawnSyncMock.mockImplementation(spawnImpl);
      existsSyncMock.mockImplementation(() => false);
      if (inheritedShim === undefined)
        delete process.env.QWEN_CODE_LAUNCHER_PATH;
      else process.env.QWEN_CODE_LAUNCHER_PATH = inheritedShim;
    }
  });

  it('reports a spawn failure of the CLI child instead of exiting silently', async () => {
    // #13076: a child that never starts comes back as
    // { status: null, signal: null, error }, which used to collapse into a
    // bare process.exit(1) with nothing on the console.
    // #13076: 起動すらしなかった子プロセスは { status: null, signal: null, error } として返ってくる。
    // 以前はこれが、コンソールに何も出さない素の process.exit(1) に潰れていた。
    // 【補足】EACCES は実行権限が無いことを示す OS エラー。errno はその数値コード。
    const spawnImpl = spawnSyncMock.getMockImplementation();
    spawnSyncMock.mockImplementation(() => ({
      status: null,
      signal: null,
      error: Object.assign(new Error('spawnSync node.exe EACCES'), {
        code: 'EACCES',
        errno: -4092,
        syscall: 'spawnSync node.exe',
      }),
    }));
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    try {
      await import('../cli-entry.js?spawn-error');
      const output = stderrSpy.mock.calls.map(([chunk]) => chunk).join('');
      expect(output).toContain('EACCES');
      expect(output).toContain('-4092');
      // The message already carries the code and syscall: not repeated.
      // メッセージ自体がコードと syscall を含んでいるので、重複して出力しない。
      expect(output.match(/EACCES/g)).toHaveLength(1);
      expect(output.match(/spawnSync node\.exe/g)).toHaveLength(1);
      expect(output).toContain('errno -4092');
      expect(output).not.toContain('next run');
      expect(output).toContain(process.execPath);
      expect(output).toContain('cli.js');
      expect(exitSpy).toHaveBeenCalledTimes(1);
      const exitCode = exitSpy.mock.calls[0][0];
      // Distinguishable from a CLI that itself exits 1, and from the
      // managed-update code 44 that triggers a relaunch.
      // CLI 自身が 1 で終了した場合とも、再起動を引き起こす管理更新のコード 44 とも区別できる値にする。
      // 【補足】126 は Unix シェルの慣習で「コマンドは見つかったが実行できなかった」を意味する。
      expect(exitCode).toBe(126);
    } finally {
      stderrSpy.mockRestore();
      spawnSyncMock.mockImplementation(spawnImpl);
    }
  });

  // 【補足】パスに errno と同じ数字（例: app-2 の "2"）が含まれていても、重複判定に惑わされず
  // "(errno -2)" を出力すること。
  it('keeps the errno when the path happens to contain its digits', async () => {
    const spawnImpl = spawnSyncMock.getMockImplementation();
    spawnSyncMock.mockImplementation(() => ({
      status: null,
      signal: null,
      error: Object.assign(
        new Error('spawnSync /srv/app-2/dist/cli.js ENOENT'),
        {
          code: 'ENOENT',
          errno: -2,
          syscall: 'spawnSync /srv/app-2/dist/cli.js',
        },
      ),
    }));
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    try {
      await import('../cli-entry.js?errno-in-path');
      const output = stderrSpy.mock.calls.map(([chunk]) => chunk).join('');
      expect(output).toContain('(errno -2)');
      expect(output.match(/ENOENT/g)).toHaveLength(1);
    } finally {
      stderrSpy.mockRestore();
      spawnSyncMock.mockImplementation(spawnImpl);
    }
  });

  // 【補足】code/errno を持たない不完全なエラーでも、空の括弧 "()" や "undefined" を出さないこと。
  it('prints no empty detail for a partial spawn error', async () => {
    const spawnImpl = spawnSyncMock.getMockImplementation();
    spawnSyncMock.mockImplementation(() => ({
      status: null,
      signal: null,
      error: new Error('spawn failed'),
    }));
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    try {
      await import('../cli-entry.js?partial-error');
      const output = stderrSpy.mock.calls.map(([chunk]) => chunk).join('');
      expect(output).toContain('spawn failed');
      expect(output).not.toMatch(/\(\s*\)/);
      expect(output).not.toContain('undefined');
    } finally {
      stderrSpy.mockRestore();
      spawnSyncMock.mockImplementation(spawnImpl);
    }
  });

  // 【補足】更新後の再起動（2 回目の spawn）自体が失敗した場合も、ランチャーのパスと
  // 「次回の起動で反映される」旨を出して 126 で終了すること。
  it('reports a spawn failure of the post-update relaunch', async () => {
    const inheritedShim = process.env.QWEN_CODE_LAUNCHER_PATH;
    const launcher =
      'C:\\Users\\test\\AppData\\Local\\qwen-code\\bin\\qwen.cmd';
    process.env.QWEN_CODE_LAUNCHER_PATH = launcher;
    existsSyncMock.mockImplementation((p) => p === launcher);
    let spawnCount = 0;
    const spawnImpl = spawnSyncMock.getMockImplementation();
    spawnSyncMock.mockImplementation(() => {
      spawnCount += 1;
      return spawnCount === 1
        ? { status: 44, signal: null }
        : {
            status: null,
            signal: null,
            error: Object.assign(new Error('spawnSync cmd.exe ENOENT'), {
              code: 'ENOENT',
              errno: -4058,
              syscall: 'spawnSync cmd.exe',
            }),
          };
    });
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    try {
      await import('../cli-entry.js?relaunch-spawn-error');
      expect(spawnSyncMock).toHaveBeenCalledTimes(2);
      const output = stderrSpy.mock.calls.map(([chunk]) => chunk).join('');
      expect(output).toContain('ENOENT');
      expect(output).toContain(launcher);
      expect(output).toContain('next run');
      expect(exitSpy).toHaveBeenCalledTimes(1);
      const exitCode = exitSpy.mock.calls[0][0];
      expect(exitCode).toBe(126);
    } finally {
      stderrSpy.mockRestore();
      spawnSyncMock.mockImplementation(spawnImpl);
      existsSyncMock.mockImplementation(() => false);
      if (inheritedShim === undefined)
        delete process.env.QWEN_CODE_LAUNCHER_PATH;
      else process.env.QWEN_CODE_LAUNCHER_PATH = inheritedShim;
    }
  });

  // 【補足】package.json を読めない場合は版を設定しない（嘘の値を入れない）。
  it('leaves the startup version unset when package metadata is unreadable', async () => {
    const inherited = process.env.QWEN_CODE_STARTUP_VERSION;
    delete process.env.QWEN_CODE_STARTUP_VERSION;
    const readFileSyncMock = vi.mocked(readFileSync);
    const impl = readFileSyncMock.getMockImplementation();
    readFileSyncMock.mockImplementation(() => {
      throw new Error('unreadable');
    });
    try {
      await import('../cli-entry.js?unreadable-metadata');
      expect(process.env.QWEN_CODE_STARTUP_VERSION).toBeUndefined();
    } finally {
      readFileSyncMock.mockImplementation(impl);
      if (inherited === undefined) delete process.env.QWEN_CODE_STARTUP_VERSION;
      else process.env.QWEN_CODE_STARTUP_VERSION = inherited;
    }
  });

  // 【補足】package.json に version が無い場合は 'unknown' を設定する。
  it('stamps unknown when the package metadata has no version', async () => {
    const inherited = process.env.QWEN_CODE_STARTUP_VERSION;
    delete process.env.QWEN_CODE_STARTUP_VERSION;
    const readFileSyncMock = vi.mocked(readFileSync);
    const impl = readFileSyncMock.getMockImplementation();
    readFileSyncMock.mockImplementation(() => '{}');
    try {
      await import('../cli-entry.js?versionless-metadata');
      expect(process.env.QWEN_CODE_STARTUP_VERSION).toBe('unknown');
    } finally {
      readFileSyncMock.mockImplementation(impl);
      if (inherited === undefined) delete process.env.QWEN_CODE_STARTUP_VERSION;
      else process.env.QWEN_CODE_STARTUP_VERSION = inherited;
    }
  });

  it('prefers the standalone launcher shim, which carries the bundled Node', async () => {
    // The standalone package launches this file through `bin/qwen`, a shim that
    // selects the BUNDLED Node — the host may have none — and announces itself
    // via QWEN_CODE_LAUNCHER_PATH. There, stamping this file would hand every
    // subprocess a `#!/usr/bin/env node` script on a machine where that resolves
    // to nothing. The shim is the entry that reaches this build; stamp it.
    // スタンドアロン版パッケージはこのファイルを `bin/qwen` 経由で起動する。これは「同梱された」Node を
    // 選ぶシム（ホストには Node が無い場合もある）で、QWEN_CODE_LAUNCHER_PATH で自分の存在を知らせる。
    // その環境でこのファイル自体を刻印すると、すべてのサブプロセスに `#!/usr/bin/env node` の
    // スクリプトを渡すことになるが、そのマシンではそれが何にも解決されない。このビルドに到達する
    // 入口はシムなので、シムを刻印する。
    const inheritedCli = process.env.QWEN_CODE_CLI;
    const inheritedShim = process.env.QWEN_CODE_LAUNCHER_PATH;
    process.env.QWEN_CODE_LAUNCHER_PATH = '/opt/qwen-standalone/bin/qwen';
    delete process.env.QWEN_CODE_CLI;
    existsSyncMock.mockImplementation(
      (p) => normalizePath(p) === '/opt/qwen-standalone/bin/qwen',
    );
    try {
      await import('../cli-entry.js?stamps-shim');
      expect(process.env.QWEN_CODE_CLI).toBe('/opt/qwen-standalone/bin/qwen');
      // And the hint is CONSUMED, not leaked: the serve/mcp fast path never
      // reaches the spawn branch that used to delete it, and a child qwen from
      // a different checkout would read the leftover shim and republish it as
      // its own entry — the wrong build, wearing this one's stamp.
      // しかもこのヒントは「消費」され、漏れ出さない: serve/mcp の高速パスは以前それを削除していた
      // spawn の分岐に到達しない。そして別のチェックアウトから起動された子 qwen が残ったシムを読むと、
      // それを自分の入口として再公開してしまう — このビルドの刻印を付けた、別のビルドになる。
      expect('QWEN_CODE_LAUNCHER_PATH' in process.env).toBe(false);
    } finally {
      if (inheritedCli === undefined) delete process.env.QWEN_CODE_CLI;
      else process.env.QWEN_CODE_CLI = inheritedCli;
      if (inheritedShim === undefined)
        delete process.env.QWEN_CODE_LAUNCHER_PATH;
      else process.env.QWEN_CODE_LAUNCHER_PATH = inheritedShim;
    }
  });

  it('hands the compile cache to the spawned CLI', async () => {
    // Without it every spawned run — one-shot `-p` included — recompiles the
    // whole bundle; only the in-process fast paths used to enable the cache.
    // これが無いと、起動されるすべての実行 — ワンショットの `-p` も含めて — がバンドル全体を
    // 再コンパイルする。以前はプロセス内の高速パスだけがキャッシュを有効にしていた。
    // 【補足】NODE_COMPILE_CACHE は Node 22 以降の機能で、V8 のコンパイル結果をディスクに保存し
    // 次回起動を速くする。
    const inherited = process.env.NODE_COMPILE_CACHE;
    delete process.env.NODE_COMPILE_CACHE;
    try {
      await import('../cli-entry.js?compile-cache');
      const spawnEnv = spawnSyncMock.mock.calls.at(-1)?.[2]?.env;
      expect(spawnEnv.NODE_COMPILE_CACHE).toBe('/tmp/node-compile-cache');
    } finally {
      if (inherited === undefined) delete process.env.NODE_COMPILE_CACHE;
      else process.env.NODE_COMPILE_CACHE = inherited;
    }
  });

  // 【補足】親から継承した NODE_COMPILE_CACHE は上書きせずそのまま渡し、
  // キャッシュが無効化されている場合（status 3）は子の env に設定しないことを確認する。
  it('keeps an inherited compile cache and a disabled one', async () => {
    const inherited = process.env.NODE_COMPILE_CACHE;
    process.env.NODE_COMPILE_CACHE = '/custom/cache';
    try {
      await import('../cli-entry.js?inherited-compile-cache');
      expect(spawnSyncMock.mock.calls.at(-1)?.[2]?.env.NODE_COMPILE_CACHE).toBe(
        '/custom/cache',
      );

      delete process.env.NODE_COMPILE_CACHE;
      // NODE_DISABLE_COMPILE_CACHE=1 makes Node report the cache as disabled.
      // NODE_DISABLE_COMPILE_CACHE=1 のとき、Node はキャッシュを無効（disabled）と報告する。
      enableCompileCacheMock.mockReturnValueOnce({ status: 3 });
      vi.resetModules();
      await import('../cli-entry.js?disabled-compile-cache');
      expect(
        'NODE_COMPILE_CACHE' in spawnSyncMock.mock.calls.at(-1)[2].env,
      ).toBe(false);
    } finally {
      if (inherited === undefined) delete process.env.NODE_COMPILE_CACHE;
      else process.env.NODE_COMPILE_CACHE = inherited;
    }
  });

  // 【補足】QWEN_HOME が '~'（ホーム）でも homedir() が例外を投げる環境では、一時ディレクトリを
  // 基点にして管理 npm のルート（<tmp>/updates/npm）を決めること（起動自体は失敗させない）。
  it('falls back to tmpdir for tilde QWEN_HOME when homedir is unavailable', async () => {
    const inheritedHome = process.env.QWEN_HOME;
    homedirMock.mockImplementation(() => {
      throw new Error('homedir unavailable');
    });
    process.env.QWEN_HOME = '~';
    try {
      await import('../cli-entry.js?tilde-home-fallback');
      expect(normalizePath(process.env.QWEN_CODE_MANAGED_NPM_ROOT)).toBe(
        '/tmp/updates/npm',
      );
    } finally {
      if (inheritedHome === undefined) delete process.env.QWEN_HOME;
      else process.env.QWEN_HOME = inheritedHome;
    }
  });

  // 【補足】Windows 以外（Linux）では子プロセスを使わず同一プロセスで dist/cli.js を import する経路。
  // vi.doMock で cli.js を空モジュールに差し替え、本物の CLI が動かないようにしている。
  describe('outside Windows', () => {
    const cliPath = fileURLToPath(new URL('../cli.js', import.meta.url));

    const inheritedCompileCache = process.env.NODE_COMPILE_CACHE;

    beforeEach(() => {
      Object.defineProperty(process, 'platform', { value: 'linux' });
      vi.doMock(cliPath, () => ({}));
      delete process.env.NODE_COMPILE_CACHE;
    });

    afterEach(() => {
      vi.doUnmock(cliPath);
      if (inheritedCompileCache === undefined) {
        delete process.env.NODE_COMPILE_CACHE;
      } else {
        process.env.NODE_COMPILE_CACHE = inheritedCompileCache;
      }
    });

    it('runs the CLI in this process with gc exposed', async () => {
      await import('../cli-entry.js?in-process');

      expect(spawnSyncMock).not.toHaveBeenCalled();
      expect(process.argv.slice(1)).toEqual([cliPath, 'review', 'check']);
      expect(typeof globalThis.gc).toBe('function');
      // Supervised relaunches and tool subprocesses inherit it from here.
      // 監視下の再起動やツールのサブプロセスは、ここから（process.env 経由で）それを継承する。
      expect(process.env.NODE_COMPILE_CACHE).toBe('/tmp/node-compile-cache');
    });

    // 【補足】managed-runtime-bootstrap 系のコマンドは版が固定（pin）された実行なので、
    // 自動更新の確認（active.json の読み込み）をせず、同一プロセスで実行することを確認する。
    it.each([
      ['managed-runtime-bootstrap'],
      ['managed-runtime-bootstrap', '--workspace-file-upload'],
      ['managed-runtime-bootstrap-worker', '/private/runtime/resource'],
    ])(
      'keeps pinned %s commands in this process and skips active updates',
      async (...args) => {
        process.argv = ['node', 'scripts/cli-entry.js', ...args];
        await import('../cli-entry.js?pinned-runtime');
        expect(spawnSyncMock).not.toHaveBeenCalled();
        expect(process.argv.slice(1)).toEqual([cliPath, ...args]);
        expect(
          readFileSync.mock.calls.some(([file]) =>
            normalizePath(file).endsWith('/active.json'),
          ),
        ).toBe(false);
        expect(
          JSON.parse(process.env.QWEN_CODE_MANAGED_NPM_PIN).version,
        ).toBeNull();
      },
    );

    // 【補足】Bun（別の JS ランタイム）では実行時に gc を公開できないため、Linux でも
    // `--expose-gc` 付きの子プロセスとして起動する。process.versions.bun を一時的に定義して模擬する。
    it('keeps the spawned child with --expose-gc under Bun', async () => {
      Object.defineProperty(process.versions, 'bun', {
        value: '1.3.14',
        configurable: true,
      });
      try {
        await import('../cli-entry.js?bun');

        expect(spawnSyncMock).toHaveBeenCalledWith(
          process.execPath,
          ['--expose-gc', expect.stringMatching(/cli\.js$/), 'review', 'check'],
          expect.anything(),
        );
      } finally {
        delete process.versions.bun;
      }
    });

    // 【補足】同一プロセス実行では、process の 'exit' イベントに登録したフックが再起動を担う。
    // 終了コード 0 なら何もせず、44 ならランチャーを起動し、元の引数を QWEN_CODE_RELAUNCH_ARGS
    // （JSON）で引き継ぐことを確認する。
    it('relaunches through the launcher when the CLI exits after an update', async () => {
      const exitListeners = process.listeners('exit');
      process.env.QWEN_CODE_LAUNCHER_PATH = '/opt/qwen-standalone/bin/qwen';
      existsSyncMock.mockImplementation(
        (p) => normalizePath(p) === '/opt/qwen-standalone/bin/qwen',
      );
      try {
        await import('../cli-entry.js?in-process-update');
        const hook = process
          .listeners('exit')
          .find((l) => !exitListeners.includes(l));

        hook(0);
        expect(spawnSyncMock).not.toHaveBeenCalled();

        hook(44);
        expect(spawnSyncMock).toHaveBeenCalledWith(
          '/opt/qwen-standalone/bin/qwen',
          [],
          expect.objectContaining({
            env: expect.objectContaining({
              QWEN_CODE_RELAUNCH_ARGS: JSON.stringify(['review', 'check']),
            }),
          }),
        );
        process.removeListener('exit', hook);
      } finally {
        delete process.env.QWEN_CODE_LAUNCHER_PATH;
      }
    });

    // 【補足】exit フックからの再起動が失敗した場合も、原因を出して 126 で終了すること。
    it('reports a failed relaunch from the exit hook and exits 126', async () => {
      const exitListeners = process.listeners('exit');
      process.env.QWEN_CODE_LAUNCHER_PATH = '/opt/qwen-standalone/bin/qwen';
      existsSyncMock.mockImplementation(
        (p) => normalizePath(p) === '/opt/qwen-standalone/bin/qwen',
      );
      const spawnImpl = spawnSyncMock.getMockImplementation();
      spawnSyncMock.mockImplementation(() => ({
        status: null,
        signal: null,
        error: Object.assign(
          new Error('spawnSync /opt/qwen-standalone/bin/qwen ENOENT'),
          {
            code: 'ENOENT',
            errno: -2,
            syscall: 'spawnSync /opt/qwen-standalone/bin/qwen',
          },
        ),
      }));
      const stderrSpy = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      let hook;
      try {
        await import('../cli-entry.js?in-process-relaunch-error');
        hook = process
          .listeners('exit')
          .find((l) => !exitListeners.includes(l));
        hook(44);
        const output = stderrSpy.mock.calls.map(([chunk]) => chunk).join('');
        expect(output).toContain('ENOENT');
        expect(output).toContain('next run');
        expect(exitSpy).toHaveBeenCalledWith(126);
      } finally {
        if (hook) process.removeListener('exit', hook);
        stderrSpy.mockRestore();
        spawnSyncMock.mockImplementation(spawnImpl);
        delete process.env.QWEN_CODE_LAUNCHER_PATH;
      }
    });
  });
});
