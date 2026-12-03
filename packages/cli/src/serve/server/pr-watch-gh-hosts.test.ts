/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: pr-watch-gh-hosts.ts のユニットテスト。
// daemon が PR ウォッチの許可ホストを決めるために gh（GitHub CLI）の hosts.yml を読む処理
// （ghConfigDir / readGhConfiguredHosts）を検証する。検証の柱は次の 3 つ:
//   1. 設定ディレクトリの解決順（GH_CONFIG_DIR → XDG_CONFIG_HOME → APPDATA → HOME）
//   2. hosts.yml のキー（ホスト名）だけを正規化して返すこと
//   3. OAuth トークン値が戻り値・ログ・YAML ライブラリの警告のどこにも漏れないこと
// 実ファイルは beforeEach で作る一時ディレクトリ（mkdtempSync）に書き、afterEach で削除する。
// 本体の呼び出し元は packages/cli/src/serve/server/pr-watch-deps.ts。
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ghConfigDir, readGhConfiguredHosts } from './pr-watch-gh-hosts.js';

// 【補足】root はテストごとの一時ディレクトリ、logs は readGhConfiguredHosts に渡す
// ログ関数が受け取ったメッセージの蓄積先（トークン漏えいの検査に使う）。
let root: string;
let logs: string[];

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'pr-watch-gh-hosts-'));
  logs = [];
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Write a hosts.yml under a fresh config dir and return its env. （新しい設定ディレクトリに hosts.yml を書き、それを指す env を返す） */
function configWith(content: string): Record<string, string> {
  const dir = path.join(root, 'gh-config');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'hosts.yml'), content, 'utf8');
  return { GH_CONFIG_DIR: dir };
}

// 【補足】readGhConfiguredHosts を呼び、比較しやすいよう Set を配列化してソートするヘルパー。
// ログは logs 配列へ集める。
function read(env: Record<string, string | undefined>): string[] {
  return [...readGhConfiguredHosts(env, (m) => logs.push(m))].sort();
}

/** Read a hosts.yml while capturing everything the library emits itself. （ライブラリ自身が出力する警告をすべて捕捉しながら hosts.yml を読む） */
function readCapturingEmissions(content: string): {
  hosts: string[];
  emitted: string;
} {
  const env = configWith(content);
  const spy = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
  try {
    const hosts = read(env);
    // Capture before restoring: mockRestore clears the call history, so
    // reading it afterwards makes the containment assertion vacuous.
    // 日本語: 復元（mockRestore）の前に取得すること。mockRestore は呼び出し履歴を消すため、
    // 後から読むと「含まれないこと」のアサーションが常に成立する無意味なものになる。
    const emitted = spy.mock.calls.map((call) => String(call[0])).join('\n');
    return { hosts, emitted };
  } finally {
    spy.mockRestore();
  }
}

// 【補足】ghConfigDir: 環境変数から gh の設定ディレクトリを決める優先順位のテスト。
describe('ghConfigDir', () => {
  it('prefers GH_CONFIG_DIR over every other source', () => {
    expect(
      ghConfigDir({
        GH_CONFIG_DIR: '/explicit',
        XDG_CONFIG_HOME: '/xdg',
        HOME: '/home/u',
      }),
    ).toBe('/explicit');
  });

  it('falls back to XDG_CONFIG_HOME/gh, then HOME/.config/gh', () => {
    expect(ghConfigDir({ XDG_CONFIG_HOME: '/xdg', HOME: '/home/u' })).toBe(
      path.join('/xdg', 'gh'),
    );
    expect(ghConfigDir({ HOME: '/home/u' })).toBe(
      path.join('/home/u', '.config', 'gh'),
    );
  });

  it('returns undefined when no source is set', () => {
    expect(ghConfigDir({})).toBeUndefined();
  });

  it('ignores an empty GH_CONFIG_DIR rather than reading the cwd', () => {
    // An empty string is unset in templated env files; treating it as a path
    // would read ./hosts.yml from the daemon's working directory.
    // 日本語: テンプレート化された env ファイルでは空文字列は「未設定」を意味する。これをパスとして
    // 扱うと daemon の作業ディレクトリの ./hosts.yml を読んでしまう。
    expect(ghConfigDir({ GH_CONFIG_DIR: '', HOME: '/home/u' })).toBe(
      path.join('/home/u', '.config', 'gh'),
    );
  });

  it('uses %AppData%/GitHub CLI on Windows', () => {
    // Stubbed rather than gated on the host platform: the PR CI profile skips
    // the Windows lane, so a runIf(win32) test would merge never having run.
    // 日本語: ホストのプラットフォームで条件分岐せずスタブで差し替える。PR の CI プロファイルは
    // Windows レーンを省略するため、runIf(win32) のテストは一度も実行されないままマージされてしまう。
    // 【補足】vi.spyOn(process, 'platform', 'get') で getter を差し替え、win32 を装っている。
    const platform = vi
      .spyOn(process, 'platform', 'get')
      .mockReturnValue('win32');
    try {
      expect(ghConfigDir({ APPDATA: 'C:\\Users\\u\\AppData\\Roaming' })).toBe(
        path.join('C:\\Users\\u\\AppData\\Roaming', 'GitHub CLI'),
      );
      // No APPDATA: the Windows branch falls through to HOME like the others.
      // 日本語: APPDATA が無い場合、Windows 分岐も他と同様に HOME へフォールバックする。
      expect(ghConfigDir({ HOME: '/home/u' })).toBe(
        path.join('/home/u', '.config', 'gh'),
      );
    } finally {
      platform.mockRestore();
    }
  });
});

// 【補足】readGhConfiguredHosts: hosts.yml の読み取り・正規化・安全性（トークン非漏えい、
// 異常ファイルでの縮退）を検証する。
describe('readGhConfiguredHosts', () => {
  it('returns an empty set when no config dir can be resolved', () => {
    expect(read({})).toEqual([]);
    expect(logs).toEqual([]);
  });

  it('returns an empty set when hosts.yml is absent, without logging', () => {
    const dir = path.join(root, 'empty-config');
    mkdirSync(dir, { recursive: true });
    expect(read({ GH_CONFIG_DIR: dir })).toEqual([]);
    expect(logs).toEqual([]);
  });

  // 【補足】ホスト名は小文字化され、www. 付きの github.com は github.com に統合される
  // （Set なので重複は 1 つになる）ことを確認する。
  it('reads the mapping keys and normalises them', () => {
    const env = configWith(
      [
        'github.com:',
        '  oauth_token: secret-token-value',
        '  user: someone',
        'GHE.Example.COM:',
        '  oauth_token: another-secret',
        'www.github.com:',
        '  user: someone',
        '',
      ].join('\n'),
    );
    expect(read(env)).toEqual(['ghe.example.com', 'github.com']);
  });

  it('drops a port so the host matches the port-free watch identity', () => {
    // pullRequestKey drops the port from a binding URL, so a configured host
    // that kept one would never match any watch identity.
    // 日本語: pullRequestKey はバインディング URL からポートを落とすため、ポートを残した
    // 設定ホストはどのウォッチ識別子（watch identity）とも一致しなくなる。
    const env = configWith('ghe.example.com:8443:\n  user: someone\n');
    expect(read(env)).toEqual(['ghe.example.com']);
  });

  // 【補足】URL 形式やスペースを含むキーなど、ホスト名として不正なキーは捨てられる。
  it('skips keys that are not hostnames', () => {
    const env = configWith(
      [
        'not a host:',
        '  user: x',
        'https://ghe.example.com:',
        '  user: x',
        'github.com:',
        '  user: x',
        '',
      ].join('\n'),
    );
    expect(read(env)).toEqual(['github.com']);
  });

  it('never returns or logs the token values', () => {
    const env = configWith(
      'github.com:\n  oauth_token: super-secret-token\n  user: private-user\n',
    );
    const hosts = read(env);
    expect(hosts).toEqual(['github.com']);
    expect(JSON.stringify(hosts)).not.toContain('super-secret-token');
    expect(logs.join('\n')).not.toContain('super-secret-token');
    expect(logs.join('\n')).not.toContain('private-user');
  });

  it('never echoes a token through a YAML parse error message', () => {
    // The yaml library quotes the offending source line in its message, and a
    // hosts.yml line carries an oauth token. Each shape below was probed to
    // throw with the token in `error.message`; the log must not carry it.
    // 日本語: yaml ライブラリはエラーメッセージに問題のソース行を引用し、hosts.yml の行には
    // OAuth トークンが入っている。下の各形状は `error.message` にトークンを含めて例外を投げることを
    // 事前に確認済み。ログにはそれが含まれてはならない。
    const shapes = [
      'github.com:\n\toauth_token: super-secret-token\n',
      'github.com: super-secret-token\n  nested: bad\n',
      'github.com:\n  oauth_token: super-secret-token\n  oauth_token: super-secret-token\n',
    ];
    for (const shape of shapes) {
      logs = [];
      expect(read(configWith(shape))).toEqual([]);
      expect(logs.length).toBeGreaterThan(0);
      expect(logs.join('\n')).not.toContain('super-secret-token');
      expect(logs.join('\n')).toContain('cannot parse gh hosts');
      // Still diagnosable: the non-echoing line number survives.
      // 日本語: 診断は可能なまま: トークンを含まない行番号は残る。
      expect(logs.join('\n')).toMatch(/at line \d+/);
    }
  });

  it('never emits a token through a YAML warning either', () => {
    // The warning path bypasses both the catch and the caller's log: the
    // library hands it to process.emitWarning with the source line attached.
    // An unresolved tag on a token line parses successfully and still writes
    // the whole line to stderr.
    // 日本語: 警告経路は catch も呼び出し元のログも通らない。ライブラリはソース行付きで
    // process.emitWarning に渡す。トークン行に未解決のタグ（!unknown）があっても構文解析は成功し、
    // それでも行全体を stderr に書き出してしまう。
    // 【補足】readCapturingEmissions で process.emitWarning をモックし、出力内容を検査している。
    const { hosts, emitted } = readCapturingEmissions(
      'github.com:\n  oauth_token: !unknown super-secret-token\n',
    );
    expect(emitted).not.toContain('super-secret-token');
    // A warning does not invalidate the host names.
    // 日本語: 警告があってもホスト名は無効にならない。
    expect(hosts).toEqual(['github.com']);
    expect(logs.join('\n')).not.toContain('super-secret-token');
    expect(logs.join('\n')).toContain('YAML warning');
    expect(logs.join('\n')).toMatch(/at line \d+/);
  });

  it('never emits a token when toJS stringifies a collection key', () => {
    // A third emission path: toJS() warns on its own when a mapping key is a
    // collection, embedding the key text, and leaves doc.errors/doc.warnings
    // empty — so neither log line nor any redaction runs. The library
    // truncates long keys, so assert on the token prefix, not the whole token.
    // 日本語: 3 つ目の出力経路: toJS() はマッピングのキーがコレクションのとき独自に警告を出し、
    // キーのテキストを埋め込む。しかも doc.errors/doc.warnings は空のままなので、ログ出力も
    // 伏せ字処理（redaction）も走らない。ライブラリは長いキーを切り詰めるため、
    // トークン全体ではなく先頭部分（super-secret）で検査する。
    const shapes = [
      '? [oauth_token: super-secret-token]\n: {}\n',
      '? {oauth_token: super-secret-token}\n: {}\n',
      'github.com: {}\n? [oauth_token: super-secret-token]\n: {}\n',
    ];
    for (const shape of shapes) {
      logs = [];
      const { hosts, emitted } = readCapturingEmissions(shape);
      expect(emitted).not.toContain('super-secret');
      expect(logs.join('\n')).not.toContain('super-secret');
      // A normal host entry beside the collection key still enumerates.
      // 日本語: コレクションキーの隣にある通常のホスト項目は、引き続き列挙される。
      expect(hosts).toEqual(
        shape.startsWith('github.com') ? ['github.com'] : [],
      );
    }
  });

  // 【補足】YAML 構文エラーでは例外を投げず、空集合＋ログに縮退する（daemon を止めない）。
  it('degrades to an empty set with a log on malformed YAML', () => {
    const env = configWith('github.com: [unclosed\n');
    expect(read(env)).toEqual([]);
    expect(logs.some((l) => l.includes('cannot parse gh hosts'))).toBe(true);
  });

  // 【補足】トップレベルがマッピング（オブジェクト）でない文書は、ログなしで空集合とする。
  it('returns an empty set for a scalar or sequence document', () => {
    expect(read(configWith('just a string'))).toEqual([]);
    expect(read(configWith('- github.com\n- ghe.example.com\n'))).toEqual([]);
    expect(logs).toEqual([]);
  });

  // POSIX-only like the FIFO case below: readRegularFile's O_NOFOLLOW is
  // undefined on Windows, so the flag is 0, the link is followed and the read
  // succeeds — the refusal this pins does not exist there.
  // 日本語: 下の FIFO のケースと同じく POSIX 限定。readRegularFile の O_NOFOLLOW は
  // Windows では未定義なのでフラグは 0 になり、リンクがたどられて読み取りが成功する。
  // つまりこのテストが固定する「拒否」の挙動は Windows には存在しない。
  // 【補足】it.runIf(条件) は条件が真のときだけテストを実行する vitest の機能。
  it.runIf(process.platform !== 'win32')(
    'degrades with a log when hosts.yml is a symlink',
    () => {
      const dir = path.join(root, 'link-config');
      mkdirSync(dir, { recursive: true });
      const target = path.join(root, 'elsewhere.yml');
      writeFileSync(target, 'github.com:\n  user: x\n', 'utf8');
      symlinkSync(target, path.join(dir, 'hosts.yml'));
      expect(read({ GH_CONFIG_DIR: dir })).toEqual([]);
      expect(logs.some((l) => l.includes('cannot read gh hosts'))).toBe(true);
    },
  );

  it.runIf(process.platform !== 'win32')(
    'does not hang when hosts.yml is a FIFO',
    () => {
      const dir = path.join(root, 'fifo-config');
      mkdirSync(dir, { recursive: true });
      execFileSync('mkfifo', [path.join(dir, 'hosts.yml')]);
      // A blocking read here would hang the refresh thread; the guarded open
      // must refuse it instead.
      // 日本語: ここでブロッキング読み取りをすると更新スレッドが止まってしまう。
      // ガード付きの open（通常ファイル以外を拒否）でこれを拒否しなければならない。
      expect(read({ GH_CONFIG_DIR: dir })).toEqual([]);
      expect(logs.some((l) => l.includes('cannot read gh hosts'))).toBe(true);
    },
  );
});
