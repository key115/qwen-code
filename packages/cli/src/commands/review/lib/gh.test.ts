/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, afterEach, vi, beforeEach } from 'vitest';
import type { MockInstance } from 'vitest';

// Mock execFileSync before gh.ts is loaded. vi.mock is hoisted by vitest
// above all imports, so gh.ts sees the mock when it imports node:child_process.
// gh.ts の読み込み前に execFileSync をモックする。
// Vitest が vi.mock を全 import の前に移すため、gh.ts が node:child_process をインポートした時点でモックが見える。
const mockExecFileSync = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({
  default: { execFileSync: mockExecFileSync },
  execFileSync: mockExecFileSync,
}));

import {
  ghEnv,
  resolveGhHost,
  setGhHost,
  parseNdjson,
  gh,
  ghRaw,
  ghWithInput,
  ghWithInputRetried,
  ensureAuthenticated,
  isOwnerRepo,
  ghApiAllNested,
} from './gh.js';

// The spawn-env pins below read CLICOLOR_FORCE, so stub it to the value that
// makes `env: ghEnv()` and `env: process.env` observably differ — otherwise
// those pins go inert on a machine that already exports CLICOLOR_FORCE=0.
// 下の子プロセス環境の検証は CLICOLOR_FORCE を見るので、ghEnv() と process.env の違いを観測できる値に固定する。
// もともと0を設定しているマシンでも検証が無意味にならないようにする。
beforeEach(() => {
  vi.stubEnv('CLICOLOR_FORCE', '1');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

// Host targeting is code, not prose: the subcommands thread `--host` here,
// and every gh child gets GH_HOST from ghEnv(). These tests pin the pure
// state machine; the spawn-level cells below pin that the env actually
// reaches `execFileSync`.
// サブコマンドが --host を渡し、ghEnv() がすべての gh 子プロセスに GH_HOST を設定することで、実装が接続先を決める。
// ここでは状態遷移を、後のプロセス起動のテストではその環境が実際に execFileSync に届くことを確かめる。
describe('setGhHost / ghEnv', () => {
  afterEach(() => setGhHost(undefined));

  it('inherits the parent env and adds no GH_HOST of its own by default', () => {
    const env = ghEnv();
    // Inherited keys survive — gh still needs PATH, HOME, its auth env.
    // 継承した変数は残す。
    // gh には PATH、HOME、認証用の環境変数が必要。
    expect(env['PATH']).toBe(process.env['PATH']);
    // Pass-through, not absence: an operator-exported GH_HOST must still reach
    // the child, so asserting `undefined` here would go red in a GHE shell
    // against correct code.
    // 運用者が設定した GH_HOST はそのまま子に渡す。
    // ここで undefined を期待すると、GHE 用のシェルで正しい実装も失敗する。
    expect(env['GH_HOST']).toBe(process.env['GH_HOST']);
  });

  it('turns off forced colour and TTY emulation before spawning gh', () => {
    // Neither default is safe to leave alone: gh reads ANY non-empty
    // GH_FORCE_TTY as "yes" (`GH_FORCE_TTY=0` still colourises), so the key is
    // deleted rather than zeroed, and NO_COLOR does NOT override an exported
    // CLICOLOR_FORCE=1, so that one is pinned to '0'.
    //
    // Forced colour is not cosmetic on this path. Measured on gh 2.97.0 with a
    // piped stdout, `CLICOLOR_FORCE=1 gh api … --jq '.[] | {sha}'` interleaves
    // SGR escapes BETWEEN tokens AND switches the output from one JSON value
    // per line to pretty-printed multi-line, so `parseNdjson`'s per-line
    // JSON.parse sees `{` on a line of its own — a failure no strip-ANSI pass
    // can undo, and `ghRaw`'s diff bytes carry the escapes into the file that
    // is written back.
    // gh は空でない GH_FORCE_TTY をすべて有効とみなし、0でも色を付けるのでキーを削除する。
    // CLICOLOR_FORCE=1 は NO_COLOR より優先されるため0に固定する。
    // 色の強制は見た目だけの違いではない。
    // gh 2.97.0 で標準出力をパイプに渡すと、トークン間に SGR が入り、1行1値の JSON が複数行の整形出力になった。
    // parseNdjson は波括弧だけの行を解析できず、後で ANSI を除いても行構造は戻らない。
    // ghRaw の差分にはエスケープがバイトとして書き戻される。
    const savedForce = process.env['CLICOLOR_FORCE'];
    const savedTty = process.env['GH_FORCE_TTY'];
    process.env['CLICOLOR_FORCE'] = '1';
    process.env['GH_FORCE_TTY'] = '1';
    try {
      const env = ghEnv();
      expect(env['CLICOLOR_FORCE']).toBe('0');
      expect('GH_FORCE_TTY' in env).toBe(false);
    } finally {
      if (savedForce === undefined) delete process.env['CLICOLOR_FORCE'];
      else process.env['CLICOLOR_FORCE'] = savedForce;
      if (savedTty === undefined) delete process.env['GH_FORCE_TTY'];
      else process.env['GH_FORCE_TTY'] = savedTty;
    }
  });

  it('with a host set, extends the inherited env with GH_HOST', () => {
    setGhHost('github.example.com');
    const env = ghEnv();
    expect(env).toBeDefined();
    expect(env!['GH_HOST']).toBe('github.example.com');
    // Inherited keys survive — gh still needs PATH, HOME, its auth env.
    // 継承した変数は残す。
    // gh には PATH、HOME、認証用の環境変数が必要。
    expect(env!['PATH']).toBe(process.env['PATH']);
  });

  it('accepts a host:port and resets on undefined or empty string', () => {
    setGhHost('ghe.internal:8443');
    expect(ghEnv()['GH_HOST']).toBe('ghe.internal:8443');
    // Reset means "adds no GH_HOST of its own", not "no env object": the
    // colour/TTY neutralising is unconditional, so ghEnv() always returns one.
    // リセット時には GH_HOST を独自に加えない。
    // 色と TTY の強制設定は常に無効化するため、ghEnv() は環境オブジェクト自体を返す。
    setGhHost('');
    expect(ghEnv()['GH_HOST']).toBe(process.env['GH_HOST']);
    setGhHost('ghe.internal');
    setGhHost(undefined);
    expect(ghEnv()['GH_HOST']).toBe(process.env['GH_HOST']);
  });

  it('rejects non-hostname input (an env value must never smuggle shell or spaces)', () => {
    expect(() => setGhHost('ghe.internal; rm -rf /')).toThrow(/--host/);
    expect(() => setGhHost('bad host')).toThrow(/--host/);
    expect(() => setGhHost('https://ghe.internal')).toThrow(/--host/);
    // The rejection is a TypeError — the subcommand handlers split usage
    // (exit 2) from fetch failure (exit 1) on exactly this class.
    // 不正な指定では TypeError を投げる。
    // サブコマンドはこの例外の型で、使い方の誤り（終了コード2）と取得失敗（終了コード1）を区別する。
    expect(() => setGhHost('bad host')).toThrow(TypeError);
    // Flag-shaped values are not hostnames (the weld interpolates unquoted).
    // フラグと同じ形の値はホスト名として扱わない。
    // コマンドを組み合わせる側では引用符なしで補間される。
    expect(() => setGhHost('--help')).toThrow(TypeError);
    // A non-empty all-whitespace value is an error, not a silent reset —
    // only ''/undefined mean "restore default".
    // 空白文字だけが入った値はエラー。
    // 既定に戻すのは空文字列か undefined の場合だけ。
    expect(() => setGhHost(' ')).toThrow(TypeError);
  });

  it('trims a padded valid host and stores the trimmed form', () => {
    setGhHost(' ghe.internal ');
    expect(ghEnv()!['GH_HOST']).toBe('ghe.internal');
    setGhHost(undefined);
  });
});

describe('resolveGhHost precedence', () => {
  it('trims the flag; an all-whitespace flag stays a real value, not an env fall-through', () => {
    expect(resolveGhHost(' ghe.example.com ')).toBe('ghe.example.com');
    const saved = process.env['GH_HOST'];
    process.env['GH_HOST'] = 'env.example.com';
    try {
      // A NON-EMPTY all-whitespace flag must NOT silently fall through to the
      // env (that would retarget a write at github.com). It is returned as ''
      // so callers validating the raw flag via setGhHost see a real value and
      // the documented TypeError fires.
      // 空白文字だけのフラグが環境の設定に暗黙で切り替わると、書き込み先が github.com に変わり得る。
      // その場合は空文字列を返し、生のフラグを setGhHost で検証する呼び出し元で仕様どおり TypeError になるようにする。
      expect(resolveGhHost(' ')).toBe('');
      // Genuinely-absent input still inherits the env.
      // 実際に指定がなければ環境の設定を継承する。
      expect(resolveGhHost(undefined)).toBe('env.example.com');
      expect(resolveGhHost('')).toBe('env.example.com');
    } finally {
      if (saved === undefined) delete process.env['GH_HOST'];
      else process.env['GH_HOST'] = saved;
    }
  });

  it('an explicit --host wins over an operator-exported GH_HOST', () => {
    // Load-bearing for the gates: a GHE operator who exports GH_HOST and
    // reviews a github.com PR must resolve to github.com, or the matcher
    // exits 6 and the write-side gates bind the wrong host.
    // GH_HOST を設定した GHE の運用者が github.com の PR を確認する場合、明示した github.com に解決されることが判定の前提。
    // 違えば照合が終了コード6で失敗し、書き込み時の検査も別のホストを参照する。
    const savedGhHost = process.env['GH_HOST'];
    process.env['GH_HOST'] = 'ghe.example.com';
    try {
      expect(resolveGhHost('github.com')).toBe('github.com');
    } finally {
      if (savedGhHost === undefined) delete process.env['GH_HOST'];
      else process.env['GH_HOST'] = savedGhHost;
    }
  });
});

describe('parseNdjson (the paginated check-runs decode)', () => {
  it('parses one JSON value per non-blank line', () => {
    // `gh api --paginate <path> --jq '.check_runs[]'` applies the jq per page
    // and emits each element on its own line (NDJSON) — NOT one array, and NOT
    // the raw `{check_runs:[…]}{check_runs:[…]}` that a plain `--paginate` would
    // concatenate and make `JSON.parse` throw on. (`gh api` has no `--slurp`;
    // one real head had 508 check runs, so the first-page-only read missed 478.)
    // gh api に --paginate と配列要素を取り出す jq を渡すと、各ページに jq が適用され、各要素が1行の NDJSON として出る。
    // 単独の --paginate はページごとのオブジェクトを連結して JSON.parse できない。
    // gh api に --slurp はなく、実例では508件のうち最初のページしか読まずに478件を取りこぼした。
    expect(parseNdjson('{"name":"a"}\n{"name":"b"}\n{"name":"c"}')).toEqual([
      { name: 'a' },
      { name: 'b' },
      { name: 'c' },
    ]);
  });

  it('is strict by default — a non-JSON line throws rather than fail open', () => {
    // A check-runs snapshot feeds CI classification, and silently dropping a
    // malformed line could hide a *failing* run — the fail-open the pagination
    // fix closed, reintroduced by lenient parsing. So the default throws.
    // チェック実行の一覧から CI 状態を判定するため、不正な行を黙って捨てれば失敗した実行が見えなくなる。
    // ページネーションで直した誤判定を緩い解析で再発させないよう、既定では例外を投げる。
    expect(() =>
      parseNdjson('{"name":"a"}\ngh version 2.x available\n{"name":"b"}'),
    ).toThrow();
  });

  it('skips a non-JSON line only when explicitly non-strict', () => {
    // The opt-in for a caller that genuinely expects interleaved notices and
    // can tolerate a lost record — not the check-runs path.
    // 通知の混入を想定し、レコードを失ってもよい呼び出し元だけが指定できる。
    // チェック実行の取得には使わない。
    expect(
      parseNdjson('{"name":"a"}\ngh version 2.x available\n{"name":"b"}', {
        strict: false,
      }),
    ).toEqual([{ name: 'a' }, { name: 'b' }]);
  });

  it('returns [] for an empty response and ignores blank lines', () => {
    expect(parseNdjson('')).toEqual([]);
    expect(parseNdjson('{"name":"a"}\n\n')).toEqual([{ name: 'a' }]);
  });
});

// ---------------------------------------------------------------------------
// Transient-error retry
// ---------------------------------------------------------------------------
// 一時エラー時の再試行。

function ghError(stderr: string): Error & { stderr: string } {
  const err = new Error(`gh: ${stderr}`) as Error & { stderr: string };
  err.stderr = stderr;
  return err;
}

describe('gh() transient-error retry', () => {
  let atomsWaitSpy: MockInstance<typeof Atomics.wait>;

  beforeEach(() => {
    mockExecFileSync.mockReset();
    // Skip the real Atomics.wait delay so tests run instantly.
    // 実際の Atomics.wait による待機を省き、テストをすぐに実行できるようにする。
    atomsWaitSpy = vi.spyOn(Atomics, 'wait').mockReturnValue('ok');
  });

  afterEach(() => {
    atomsWaitSpy.mockRestore();
    setGhHost(undefined);
  });

  it('retries on HTTP 503 and succeeds, logging to stderr', () => {
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    mockExecFileSync
      .mockImplementationOnce(() => {
        throw ghError(
          'No server is currently available to service your request. (HTTP 503)',
        );
      })
      .mockReturnValueOnce('{"ok":true}\n');

    const result = gh('api', 'repos/o/r/pulls/1');
    expect(result).toBe('{"ok":true}');
    expect(mockExecFileSync).toHaveBeenCalledTimes(2);
    expect(stderrSpy).toHaveBeenCalledWith(
      expect.stringContaining('retrying in 3000ms'),
    );
    stderrSpy.mockRestore();
  });

  it('retries up to MAX_RETRIES (2) then throws', () => {
    const err503 = ghError('server is currently unavailable (HTTP 503)');
    mockExecFileSync
      .mockImplementationOnce(() => {
        throw err503;
      })
      .mockImplementationOnce(() => {
        throw err503;
      })
      .mockImplementationOnce(() => {
        throw err503;
      });

    expect(() => gh('api', 'repos/o/r/pulls/1')).toThrow(
      /server is currently unavailable/,
    );
    expect(mockExecFileSync).toHaveBeenCalledTimes(3); // 1 initial + 2 retries（初回1回と再試行2回。）
  });

  it('does not retry on non-transient errors (e.g. HTTP 404)', () => {
    mockExecFileSync.mockImplementationOnce(() => {
      throw ghError('Not Found (HTTP 404)');
    });

    expect(() => gh('api', 'repos/o/r/pulls/999')).toThrow(/Not Found/);
    expect(mockExecFileSync).toHaveBeenCalledTimes(1);
  });

  it('applies increasing delay between retries', () => {
    const err502 = ghError('Bad Gateway (HTTP 502)');
    mockExecFileSync
      .mockImplementationOnce(() => {
        throw err502;
      })
      .mockImplementationOnce(() => {
        throw err502;
      })
      .mockReturnValueOnce('ok\n');

    gh('api', 'test');
    // Atomics.wait called with 3000ms then 6000ms
    // Atomics.wait は最初に3000ミリ秒、次に6000ミリ秒を指定して呼ばれる。
    expect(atomsWaitSpy).toHaveBeenCalledTimes(2);
    expect(atomsWaitSpy.mock.calls[0]![3]).toBe(3000);
    expect(atomsWaitSpy.mock.calls[1]![3]).toBe(6000);
  });
});

describe('ghWithInputRetried() DOES retry (idempotent writes)', () => {
  beforeEach(() => {
    mockExecFileSync.mockReset();
  });

  it('retries a transient HTTP 500 and succeeds on the second attempt', () => {
    // The symmetric contract to ghWithInput's single-call pin below: the
    // retried variant exists precisely so publish-assets' content-hashed PUTs
    // survive a proxy blip, and a regression rewiring it to the plain
    // execFileSync path must fail here.
    // 下の ghWithInput の呼び出し1回の検証と対になる。
    // 再試行版は、プロキシの一時障害があっても publish-assets が内容ハッシュで識別する PUT を完了できるようにするもの。
    // 通常の execFileSync に戻ればこのテストで失敗する。
    mockExecFileSync
      .mockImplementationOnce(() => {
        throw ghError('Internal Server Error (HTTP 500)');
      })
      .mockReturnValueOnce('{"content":{}}\n');

    const result = ghWithInputRetried('{"x":1}', 'api', '--input', '-');
    expect(result).toBe('{"content":{}}');
    expect(mockExecFileSync).toHaveBeenCalledTimes(2);
    expect(mockExecFileSync.mock.calls[0]![2]).toHaveProperty(
      'input',
      '{"x":1}',
    );
  });

  it('throws immediately on a NON-transient error', () => {
    mockExecFileSync.mockImplementationOnce(() => {
      throw ghError('HTTP 401: Bad credentials');
    });
    expect(() => ghWithInputRetried('{"x":1}', 'api', '--input', '-')).toThrow(
      /401/,
    );
    expect(mockExecFileSync).toHaveBeenCalledTimes(1);
  });
});

describe('ghWithInput() does NOT retry (non-idempotent POST)', () => {
  beforeEach(() => {
    mockExecFileSync.mockReset();
  });

  it('throws immediately on HTTP 500 without retrying', () => {
    mockExecFileSync.mockImplementationOnce(() => {
      throw ghError('Internal Server Error (HTTP 500)');
    });

    expect(() =>
      ghWithInput('{"body":"review"}', 'api', '--input', '-'),
    ).toThrow(/Internal Server Error/);
    expect(mockExecFileSync).toHaveBeenCalledTimes(1);
  });

  it('passes input through on success', () => {
    mockExecFileSync.mockReturnValueOnce('{"id":1}\n');

    const result = ghWithInput('{"body":"review"}', 'api', '--input', '-');
    expect(result).toBe('{"id":1}');
    expect(mockExecFileSync.mock.calls[0]![2]).toHaveProperty(
      'input',
      '{"body":"review"}',
    );
    expect(mockExecFileSync.mock.calls[0]![2]).toHaveProperty(
      'env.CLICOLOR_FORCE',
      '0',
    );
  });
});

describe('ensureAuthenticated() transient retry', () => {
  let atomsWaitSpy: MockInstance<typeof Atomics.wait>;

  beforeEach(() => {
    mockExecFileSync.mockReset();
    atomsWaitSpy = vi.spyOn(Atomics, 'wait').mockReturnValue('ok');
  });

  afterEach(() => {
    atomsWaitSpy.mockRestore();
  });

  it('retries once on transient failure then succeeds', () => {
    mockExecFileSync
      .mockImplementationOnce(() => {
        throw new Error('keyring unlock failed');
      })
      .mockReturnValueOnce(Buffer.from(''));

    expect(() => ensureAuthenticated()).not.toThrow();
    expect(mockExecFileSync).toHaveBeenCalledTimes(2);
    expect(atomsWaitSpy).toHaveBeenCalledTimes(1);
    expect(atomsWaitSpy.mock.calls[0]![3]).toBe(2000);
    expect(mockExecFileSync.mock.calls[0]![2]).toHaveProperty(
      'env.CLICOLOR_FORCE',
      '0',
    );
  });

  it('throws after one retry when auth genuinely fails', () => {
    mockExecFileSync.mockImplementation(() => {
      throw new Error('not logged in');
    });

    expect(() => ensureAuthenticated()).toThrow(
      'gh CLI is not authenticated. Run `gh auth login` and retry.',
    );
    expect(mockExecFileSync).toHaveBeenCalledTimes(2); // 1 initial + 1 retry（初回1回と再試行1回。）
  });

  it('does not retry when gh is not installed (ENOENT)', () => {
    const enoent = new Error('spawn gh ENOENT') as NodeJS.ErrnoException;
    enoent.code = 'ENOENT';
    mockExecFileSync.mockImplementation(() => {
      throw enoent;
    });

    expect(() => ensureAuthenticated()).toThrow(
      'gh CLI is not authenticated. Run `gh auth login` and retry.',
    );
    expect(mockExecFileSync).toHaveBeenCalledTimes(1); // no retry（再試行しない。）
    expect(atomsWaitSpy).not.toHaveBeenCalled();
  });
});

describe('ghRaw()', () => {
  beforeEach(() => {
    mockExecFileSync.mockReset();
  });

  afterEach(() => setGhHost(undefined));

  it('returns bytes untouched — no trim, no CRLF rewrite, no utf8 loss', () => {
    // A real Buffer carrying an invalid-UTF-8 byte (0xE9, Latin-1 é): the
    // latin1 decode must actually execute and preserve it. Mocking a JS
    // string here would make String.prototype.toString an identity call and
    // the decode would never run — a utf8 refactor would ship green while
    // corrupting the byte to U+FFFD.
    // UTF-8 として不正な1バイト（Latin-1 の é、0xE9）を実際の Buffer に入れ、latin1 の復号で保持されることを確かめる。
    // JS 文字列をモックに返すと toString は同じ文字列を返して復号を通らず、utf8 に変更して U+FFFD に化けてもテストが通ってしまう。
    mockExecFileSync.mockReturnValueOnce(
      Buffer.from(' line one\r\n é\r\n', 'latin1'),
    );
    expect(ghRaw('pr', 'diff', '1')).toBe(' line one\r\n é\r\n');
    expect(mockExecFileSync).toHaveBeenCalledWith(
      'gh',
      expect.any(Array),
      expect.objectContaining({
        encoding: 'buffer',
        // The spawn must hand over ghEnv(), not the raw parent env — that is
        // the delivery path for the colour/TTY neutralising.
        // 子プロセスに ghEnv() の環境を渡してこそ、色や TTY の強制を無効にできる。
        // 親の生の環境を使っていないことを確認する。
        env: expect.objectContaining({ CLICOLOR_FORCE: '0' }),
      }),
    );
  });

  it('gh() still trims and normalises (the contrast pin)', () => {
    mockExecFileSync.mockReturnValueOnce(' a\r\nb\n');
    expect(gh('pr', 'diff', '1')).toBe('a\nb');
  });
});

describe('isOwnerRepo', () => {
  it('allows a dash-prefixed REPO name but rejects a dash-prefixed OWNER', () => {
    // GitHub repo names can start with a hyphen (yezhaodan/-Git exists since
    // 2018); owners cannot. Only the owner half carries the flag-shape ban —
    // pinning BOTH directions so a "simplify to one segment rule" mutation
    // goes red (real dash-prefixed repos must stay reviewable).
    // GitHub の所有者名はハイフンで始められないが、リポジトリ名には実例がある（yezhaodan/-Git は2018年から存在）。
    // 両方を同じ規則にまとめて有効な名前まで拒否する変更を検出するため、所有者とリポジトリをそれぞれ検証する。
    expect(isOwnerRepo('yezhaodan/-Git')).toBe(true);
    expect(isOwnerRepo('-evil/repo')).toBe(false);
    expect(isOwnerRepo('QwenLM/qwen-code')).toBe(true);
    expect(isOwnerRepo('../escape')).toBe(false);
    expect(isOwnerRepo('owner/..')).toBe(false);
  });
});

describe('ghRaw() transient retry (buffer stderr)', () => {
  let atomsWaitSpy: MockInstance<typeof Atomics.wait>;

  beforeEach(() => {
    mockExecFileSync.mockReset();
    atomsWaitSpy = vi.spyOn(Atomics, 'wait').mockReturnValue('ok');
  });

  afterEach(() => {
    atomsWaitSpy.mockRestore();
    setGhHost(undefined);
  });

  it('still retries on HTTP 503 when stderr arrives as a Buffer', () => {
    // In bytes mode `err.stderr` is a Buffer, so the typed-stderr check in
    // isTransientGhError cannot fire — retry depends on the marker being in
    // err.message (Node embeds it there). Pin that the retry still fires.
    // バイトモードでは err.stderr は Buffer なので isTransientGhError の文字列用チェックには一致しない。
    // Node が err.message に入れる印で一時エラーと認識し、再試行できることを確かめる。
    const err = new Error(
      'gh: No server is currently available (HTTP 503)',
    ) as Error & { stderr: Buffer };
    err.stderr = Buffer.from('No server is currently available (HTTP 503)');
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    mockExecFileSync
      .mockImplementationOnce(() => {
        throw err;
      })
      .mockReturnValueOnce(Buffer.from('ok'));
    expect(ghRaw('pr', 'diff', '1')).toBe('ok');
    expect(mockExecFileSync).toHaveBeenCalledTimes(2);
    stderrSpy.mockRestore();
  });
});

describe('ghApiAllNested() paginates, decodes, and fails closed', () => {
  beforeEach(() => {
    mockExecFileSync.mockReset();
  });

  afterEach(() => setGhHost(undefined));

  it('passes --paginate and the per-key jq, and decodes the streamed NDJSON', () => {
    // presubmit.test.ts mocks this helper out entirely, so nothing in the suite
    // pins the argv it actually builds — yet that argv IS the fix for the
    // first-page-only CI-classification bug: a plain ghApiAll would concatenate
    // raw `{<key>:[…]}` pages into unparseable output, so this instead streams
    // each element as NDJSON via `--paginate --jq '.<key>[]'`. A `--slurp`-based
    // rewrite is not a drop-in here: these commands shell out to the caller's
    // `gh` with no minimum-version gate, and `--slurp` is not available on every
    // gh this runs against. A refactor that dropped --paginate, projected a
    // single object (`.key` not `.key[]`), or switched the transport fails here.
    // presubmit.test.ts はこのヘルパー全体をモックするため、実際の引数をここで検証する。
    // CI 分類で最初のページしか見なかった問題の修正はこの引数にある。
    // 生のページを連結する ghApiAll では解析できないため、--paginate とキー配下の各要素を取り出す --jq を使って NDJSON として読む。
    // 呼び出し元の gh に最低バージョンを要求しておらず --slurp のない版もあるので、単純な置換はできない。
    // ページ取得を外す、配列の要素でなく単一のオブジェクトを投影する、受け渡し方法を変える、といった変更を検出する。
    mockExecFileSync.mockReturnValueOnce('{"name":"a"}\n{"name":"b"}\n');

    const result = ghApiAllNested(
      'repos/o/r/commits/sha/check-runs',
      'check_runs',
    );

    expect(mockExecFileSync).toHaveBeenCalledWith(
      'gh',
      [
        'api',
        '--paginate',
        'repos/o/r/commits/sha/check-runs',
        '--jq',
        '.check_runs[]',
      ],
      expect.anything(),
    );
    // One request per call: a silent second round-trip (e.g. an empty-result
    // fallback to an older-gh workaround) would double the CI-snapshot fetches.
    // 1回の呼び出しにつきリクエストは1回。
    // 空の結果で古い gh 用の回避策に切り替えるなど、裏でもう1回往復すると CI スナップショットの取得数が倍になる。
    expect(mockExecFileSync).toHaveBeenCalledTimes(1);
    expect(result).toEqual([{ name: 'a' }, { name: 'b' }]);
  });

  it('interpolates the caller-provided key into the jq projection', () => {
    // The jq expression is templated on `key`, not hardcoded to check_runs: pin
    // a second key so a regression that bakes in the first call site's key
    // (silently mis-projecting other endpoints' nested arrays) goes red.
    // jq 式は key から組み立てる。
    // 最初の呼び出し元の check_runs を固定すると他のエンドポイントの配列を取り違えるので、2つ目のキーでも検証する。
    mockExecFileSync.mockReturnValueOnce('');

    ghApiAllNested('repos/o/r/actions/workflows', 'workflows');

    const argv = mockExecFileSync.mock.calls[0][1];
    expect(argv).toContain('--jq');
    expect(argv[argv.indexOf('--jq') + 1]).toBe('.workflows[]');
    expect(mockExecFileSync).toHaveBeenCalledTimes(1);
  });

  it('surfaces a non-transient fetch failure instead of an empty snapshot', () => {
    // ghApiAllNested has no defensive `return []` (unlike ghApiAll): a failed
    // fetch must throw, not collapse to an empty list. If it were harmonized
    // with ghApiAll's `try { … } catch { return []; }`, a non-transient 403/401
    // (TRANSIENT_RE only covers the 5xx family, so it is not retried) would hand
    // classifyCi([], []) the no_checks/totalChecks:0 state the approve gate
    // exempts — the fail-open this file's pagination fix exists to close.
    // ghApiAllNested は ghApiAll と違い、取得失敗を空配列にせず例外を投げる。
    // 403 や401は5xx用の TRANSIENT_RE に該当せず再試行されない。
    // ここで空配列を返すと classifyCi は no_checks、totalChecks:0 を返して承認条件の例外に入り、ページネーションの修正が防ぐべき見逃しを再発させる。
    mockExecFileSync.mockImplementationOnce(() => {
      throw ghError('Not Found (HTTP 404)');
    });

    expect(() =>
      ghApiAllNested('repos/o/r/commits/sha/check-runs', 'check_runs'),
    ).toThrow(/Not Found/);
    expect(mockExecFileSync).toHaveBeenCalledTimes(1);
  });

  it('fails closed on a malformed streamed line (strict-parse wiring)', () => {
    // ghApiAllNested opts into strict parsing: flipping it to strict:false would
    // silently skip a non-JSON line — e.g. an interleaved `gh version …` upgrade
    // notice — hiding a failing check run. Blank lines are skipped
    // unconditionally, so the fixture is a non-blank, non-JSON *string* line.
    // ghApiAllNested は厳密な解析を明示する。
    // 緩くすると、混入した gh の更新通知など JSON でない行を読み飛ばして、失敗したチェックを見落とし得る。
    // 空行は常に除外するので、空でない非 JSON 文字列を使う。
    mockExecFileSync.mockReturnValueOnce(
      '{"name":"a"}\ngh version 2.x available\n{"name":"b"}',
    );

    expect(() =>
      ghApiAllNested('repos/o/r/commits/sha/check-runs', 'check_runs'),
    ).toThrow();
  });

  it('decodes every streamed record (no silent page cap)', () => {
    // A decode-side cap defeats the pagination fix but is invisible to a
    // 2-record fixture (`.slice(0, 30)` still returns both). Feed well past one
    // default page — a documented real head had 508 check runs — so any cap
    // below this count reddens and a failing run can never hide behind it.
    // 復号時に件数の上限を設けるとページネーションが無意味になるが、2件の入力では30件までに制限しても検出できない。
    // 実際に1コミットで508件あったので、既定の1ページを大きく超える件数を与え、途中で件数を切って失敗した実行を隠す変更を検出する。
    const lines = Array.from(
      { length: 509 },
      (_, i) => `{"name":"r${i}"}`,
    ).join('\n');
    mockExecFileSync.mockReturnValueOnce(lines);

    expect(
      ghApiAllNested('repos/o/r/commits/sha/check-runs', 'check_runs'),
    ).toHaveLength(509);
  });
});
