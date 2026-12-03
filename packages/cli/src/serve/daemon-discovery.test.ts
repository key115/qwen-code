/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: daemon-discovery.ts（起動中の `qwen serve` デーモンを他プロセスから
// 見つけるためのディスカバリーレコード `daemon-<port>.json` と、トークンファイル
// `daemon-<port>-<pid>.token` の読み書き）の単体テスト。
// - 各テストは OS の一時ディレクトリに専用ディレクトリを作り（beforeEach）、終わったら削除する
//   （afterEach）ので、実際の ~/.qwen/daemon には一切触れない。モックは使わず実ファイルで検証する。
// - 本番での書き手は packages/cli/src/serve/run-qwen-serve.ts、読み手は
//   packages/cli/src/commands/daemon.ts / attach.ts。ここの検証が壊れると `qwen daemon` や
//   `qwen attach` がデーモンを見つけられなくなる。
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  daemonDiscoveryFilePath,
  daemonDiscoveryUrl,
  daemonTokenFilePath,
  isProcessAlive,
  readDaemonDiscoveries,
  readDaemonToken,
  removeDaemonDiscovery,
  removeDaemonToken,
  removeStaleDaemonTokens,
  resolveDaemonDiscoveryDir,
  writeDaemonDiscovery,
  writeDaemonToken,
  type DaemonDiscoveryRecord,
} from './daemon-discovery.js';

// 【補足】テストごとに作り直す一時ディレクトリ（各 API の `dir` 引数に渡し、既定の保存先を使わせない）。
let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-daemon-discovery-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

// 【補足】有効なディスカバリーレコードを作るヘルパー。`overrides` で一部の項目だけ差し替えられる
// （`Partial<T>` は T の全プロパティを省略可能にした型）。末尾の `satisfies DaemonDiscoveryRecord` は
// 「戻り値がこの型の条件を満たすか」をコンパイル時に検査しつつ、推論された具体的な型はそのまま保つ
// TypeScript の構文（Java のキャストと違い、実行時には何もしない）。
function record(overrides: Partial<DaemonDiscoveryRecord> = {}) {
  return {
    v: 1,
    pid: process.pid,
    port: 4170,
    hostname: '127.0.0.1',
    url: 'http://127.0.0.1:4170',
    workspaces: ['/tmp/project'],
    primaryWorkspace: '/tmp/project',
    startedAt: '2026-10-19T00:00:00.000Z',
    auth: 'none',
    logPath: '/tmp/daemon.log',
    ...overrides,
  } satisfies DaemonDiscoveryRecord;
}

describe('daemon discovery records', () => {
  // 【補足】書き込んだレコードがそのまま読み戻せること（ラウンドトリップ）と、保存先のパスが
  // daemonDiscoveryFilePath() の計算結果（`daemon-4170.json`）と一致することを確認する。
  it('round-trips a record through the discovery directory', () => {
    const written = writeDaemonDiscovery(record(), dir);
    expect(written).toBe(daemonDiscoveryFilePath(4170, dir));

    const { entries, invalid } = readDaemonDiscoveries(dir);
    expect(invalid).toEqual([]);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.record).toEqual(record());
  });

  // 【補足】レコードには URL やワークスペースのパスが含まれるので、所有者だけが読み書きできる
  // パーミッション 0600 で作られることを確認する。Windows には POSIX のモードビットが無いので何もしない。
  it('writes the record with private permissions on POSIX', () => {
    if (process.platform === 'win32') return;
    const written = writeDaemonDiscovery(record(), dir);
    expect(fs.statSync(written).mode & 0o777).toBe(0o600);
  });

  // 【補足】認証トークンを保存する「サイドカー（sidecar）」ファイル（レコードの横に置く別ファイル）の
  // 書き込み → 0600 であること → 読み戻し → 削除 → 削除後は undefined、という一連の動作を確認する。
  // ファイル名に pid を含めるのは、同じポートで再起動したデーモンのトークンと区別するため。
  it('round-trips a pid-scoped token sidecar with private permissions', () => {
    const written = writeDaemonToken(4170, process.pid, 'secret', dir);
    expect(written).toBe(daemonTokenFilePath(4170, process.pid, dir));
    if (process.platform !== 'win32') {
      expect(fs.statSync(written).mode & 0o777).toBe(0o600);
    }
    expect(readDaemonToken(4170, process.pid, dir)).toBe('secret');
    expect(removeDaemonToken(4170, process.pid, dir)).toBe(true);
    expect(readDaemonToken(4170, process.pid, dir)).toBeUndefined();
  });

  // 【補足】removeStaleDaemonTokens(port, keepPid) が「同じポートで、keepPid 以外の pid」のトークンだけを
  // 消すことを確認する。ここでは 4170 番の pid 111（古いインスタンス）だけが消え、現在の pid 222 と
  // 別ポート 4171 のものは残る。再起動のたびに古いトークンが溜まり続けないようにするための処理。
  it('removes token sidecars for other instances on the same port', () => {
    writeDaemonToken(4170, 111, 'old', dir);
    writeDaemonToken(4170, 222, 'current', dir);
    writeDaemonToken(4171, 333, 'other-port', dir);

    expect(removeStaleDaemonTokens(4170, 222, dir)).toEqual([
      'daemon-4170-111.token',
    ]);
    expect(fs.existsSync(daemonTokenFilePath(4170, 111, dir))).toBe(false);
    expect(fs.existsSync(daemonTokenFilePath(4170, 222, dir))).toBe(true);
    expect(fs.existsSync(daemonTokenFilePath(4171, 333, dir))).toBe(true);
  });

  // 【補足】壊れた JSON（4171）や型が不正なレコード（pid が文字列の 4172）があっても、一覧取得全体は
  // 失敗せず、正常なもの（4170）は entries に、不正なものは invalid に分けて返すことを確認する。
  // 1 つのゴミファイルのせいで全デーモンが見えなくなるのを防ぐため。
  it('skips malformed records without failing the whole listing', () => {
    writeDaemonDiscovery(record(), dir);
    fs.writeFileSync(path.join(dir, 'daemon-4171.json'), '{not json');
    fs.writeFileSync(
      path.join(dir, 'daemon-4172.json'),
      JSON.stringify({ ...record(), pid: 'nope' }),
    );

    const { entries, invalid } = readDaemonDiscoveries(dir);
    expect(entries.map((entry) => entry.record.port)).toEqual([4170]);
    expect(invalid.map((item) => path.basename(item.path))).toEqual([
      'daemon-4171.json',
      'daemon-4172.json',
    ]);
  });

  // 【補足】再起動用の任意項目（startupWorkspaces / conversationsDir / web / requireAuth）について、
  // 1. 正しい値があれば有効なレコードとして読める（restartable）
  // 2. 値があっても型や中身が不正なら invalid になる（空文字のワークスペース、文字列の web、
  //    数値の requireAuth）
  // ことを確認する。「省略可能」だが「書かれていれば厳密に検査する」という仕様の確認。
  it('validates the restart fields while keeping them optional', () => {
    const restartable = record({
      startupWorkspaces: ['/tmp/project'],
      conversationsDir: path.join(dir, 'Conversations'),
      web: false,
      requireAuth: true,
    });
    writeDaemonDiscovery(restartable, dir);
    fs.writeFileSync(
      path.join(dir, 'daemon-4171.json'),
      JSON.stringify({ ...record(), port: 4171, startupWorkspaces: [''] }),
    );
    fs.writeFileSync(
      path.join(dir, 'daemon-4172.json'),
      JSON.stringify({ ...record(), port: 4172, web: 'yes' }),
    );
    fs.writeFileSync(
      path.join(dir, 'daemon-4173.json'),
      JSON.stringify({ ...record(), port: 4173, requireAuth: 1 }),
    );

    const { entries, invalid } = readDaemonDiscoveries(dir);
    expect(entries.map((entry) => entry.record)).toEqual([restartable]);
    expect(invalid.map((item) => path.basename(item.path))).toEqual([
      'daemon-4171.json',
      'daemon-4172.json',
      'daemon-4173.json',
    ]);
  });

  // 【補足】`it.each([...])` は配列の各要素について同じテストを繰り返す vitest の機能（JUnit の
  // パラメータ化テストに相当）。タイトルの `%j` には要素が JSON 形式で埋め込まれる。
  // 会話保存先（conversationsDir）として、空文字・相対パス・`~` 始まり・NUL 文字入り・数値などは
  // すべて拒否され、レコード全体が 'invalid record' になることを確認する。再起動時に不正なパスへ
  // 書き込ませないための検証。
  it.each(['', '.', 'relative/root', '~/Conversations', '/root\0suffix', 42])(
    'rejects an invalid Conversations root in a discovery record: %j',
    (conversationsDir) => {
      fs.writeFileSync(
        path.join(dir, 'daemon-4170.json'),
        JSON.stringify({ ...record(), conversationsDir }),
      );
      const { entries, invalid } = readDaemonDiscoveries(dir);
      expect(entries).toEqual([]);
      expect(invalid).toEqual([
        {
          path: path.join(dir, 'daemon-4170.json'),
          reason: 'invalid record',
        },
      ]);
    },
  );

  // 【補足】expectedPid を指定した削除は、レコードの pid が一致するときだけ行われることを確認する。
  // 終了中の古いデーモンが、同じポートで既に起動した新しいデーモンのレコードを誤って消さないための仕組み。
  it('removes a record only for the expected process', () => {
    const written = writeDaemonDiscovery(record(), dir);
    expect(
      removeDaemonDiscovery(4170, { dir, expectedPid: process.pid + 1 }),
    ).toBe(false);
    expect(fs.existsSync(written)).toBe(true);

    expect(removeDaemonDiscovery(4170, { dir, expectedPid: process.pid })).toBe(
      true,
    );
    expect(fs.existsSync(written)).toBe(false);
  });

  // 【補足】環境変数 QWEN_RUNTIME_DIR があれば、グローバルディレクトリ（~/.qwen）より優先して
  // `<QWEN_RUNTIME_DIR>/daemon` を保存先にすることを確認する。process.env を汚さないよう、
  // env オブジェクトを引数で直接渡している。
  it('resolves QWEN_RUNTIME_DIR before the global directory', () => {
    expect(resolveDaemonDiscoveryDir({ QWEN_RUNTIME_DIR: dir })).toBe(
      path.join(dir, 'daemon'),
    );
  });

  // 【補足】`0.0.0.0` や `[::]`（全インターフェースで待ち受ける「ワイルドカード bind」）は接続先としては
  // 使えないので、127.0.0.1 に書き換えられることを確認する。通常のアドレスはそのまま返る。
  it('rewrites wildcard binds to loopback for probing', () => {
    expect(daemonDiscoveryUrl('http://0.0.0.0:4170')).toBe(
      'http://127.0.0.1:4170',
    );
    expect(daemonDiscoveryUrl('http://[::]:4170')).toBe(
      'http://127.0.0.1:4170',
    );
    expect(daemonDiscoveryUrl('http://127.0.0.1:4170')).toBe(
      'http://127.0.0.1:4170',
    );
  });

  // 【補足】自分自身のプロセス（必ず生きている）について isProcessAlive() が true を返すことを確認する。
  it('reports liveness for the current process', () => {
    expect(isProcessAlive(process.pid)).toBe(true);
  });
});
