/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  readLocalBootId,
  readPidNamespaceId,
  readProcStartToken,
} from '../../../src/peer/identity.js';
import {
  pidOfRecordFilename,
  readLiveSessionRecords,
  removeOwnRecord,
  removeOwnRecordSync,
  resolveQwenHome,
  type SessionRecord,
  writeOwnRecord,
} from '../../../src/peer/registry.js';
import { arePermissionBitsEnforced } from '../../test-utils/permission-bits.js';

// 【補足】このファイルの役割: src/peer/registry.ts（セッション登録簿）のテスト。登録簿は
// <QWEN_HOME>/sessions/ 配下に、動いている各セッションが「<pid>.json」（同じ pid で 2 つ目以降は
// 「<pid>-<8 桁の 16 進数>.json」）としてレコードを置くディレクトリで、他セッションはここを読んで
// 通信相手（ソケットパスとトークン）を見つける。主な検証点:
// - ファイル名の規則（pidOfRecordFilename）と、書き込みの安全性（所有者のみの権限、一時ファイルを残さない原子的な書き込み）。
// - 他者のレコード（新しいスキーマ・別 PID 名前空間・シンボリックリンク・読めないファイル）を上書きしないこと。
// - 生存判定: PID が生きていても、プロセス開始トークン（PID 再利用の検出）・ブート ID・PID 名前空間が
//   一致しないレコードは死んだものとして扱うこと。読み取り時には何も削除しないこと。
// - QWEN_HOME の解決順序。

const isPosix = process.platform !== 'win32';
const isLinux = process.platform === 'linux';

// 【補足】各テストで「一時ディレクトリ/sessions」をパスとして用意する（sessions 自体はまだ作らない。
// 書き込み関数がディレクトリを作る動作も検証対象のため）。後片付けは親の一時ディレクトリごと削除する。
let dir: string;

beforeEach(() => {
  dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'qpr-')), 'sessions');
});

afterEach(() => {
  fs.rmSync(path.dirname(dir), { recursive: true, force: true });
});

// 【補足】このテストプロセス自身を表す（＝生存判定に通る）レコードを作る。必要な項目だけ上書きできる。
function ownRecord(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    schemaVersion: 1,
    pid: process.pid,
    procStart: readProcStartToken(process.pid),
    pidNs: readPidNamespaceId(),
    sessionId: 'own',
    cwd: '/w',
    name: 'own',
    startedAt: 10,
    qwenVersion: null,
    kind: 'external',
    ipcPath: '/tmp/own.sock',
    ipcToken: 'tok',
    ...overrides,
  };
}

// 【補足】writeOwnRecord を通さずにファイルを直接置く（他プロセスが書いたレコードや壊れたファイルを模擬する）。
// contents が文字列ならそのまま、そうでなければ JSON にして書く。
function plant(name: string, contents: unknown): string {
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, name);
  fs.writeFileSync(
    filePath,
    typeof contents === 'string' ? contents : JSON.stringify(contents),
  );
  return filePath;
}

describe('pidOfRecordFilename', () => {
  it.each([
    ['123.json', 123],
    ['123-0a1b2c3d.json', 123],
    ['007.json', null],
    ['2026-notes.json', null],
    ['123-0A1B2C3D.json', null],
    ['123-0a1b2c3.json', null],
    ['123.json.0a1b2c3d4e5f.tmp', null],
    ['0.json', null],
    // 【補足】レコードとして認めるのは「先頭 0 なしの正の整数.json」か「それ + '-' + 小文字 16 進 8 桁.json」だけ。
    // 先頭ゼロ・無関係なファイル・大文字 16 進・桁不足・書き込み途中の一時ファイル・pid 0 は null（無視）。
  ])('%s -> %s', (name, pid) => {
    expect(pidOfRecordFilename(name)).toBe(pid);
  });
});

describe('writeOwnRecord', () => {
  // 【補足】<pid>.json として書かれ、内容が一致し、一時ファイルが残らない（一時ファイルに書いてから rename する
  // 原子的な書き込みのため）。POSIX ではディレクトリ 0700・ファイル 0600（トークンを他ユーザーに読ませない）。
  it('publishes the PID-keyed record, owner-only, with no temporary left behind', async () => {
    const written = await writeOwnRecord(dir, ownRecord());
    expect(path.basename(written)).toBe(`${process.pid}.json`);
    expect(JSON.parse(fs.readFileSync(written, 'utf8'))).toEqual(ownRecord());
    expect(fs.readdirSync(dir)).toEqual([`${process.pid}.json`]);
    if (isPosix) {
      expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(written).mode & 0o777).toBe(0o600);
    }
  });

  // 【補足】1 プロセスで複数のセッション（エンドポイント）を公開する場合、2 つ目は <pid>-<乱数>.json の
  // 新しく作った（minted）名前を使い、1 つ目は上書きしない。
  it('takes a minted name when this process already holds the PID-keyed one', async () => {
    const first = await writeOwnRecord(dir, ownRecord({ sessionId: 'one' }));
    const second = await writeOwnRecord(dir, ownRecord({ sessionId: 'two' }));
    expect(path.basename(second)).toMatch(
      new RegExp(`^${process.pid}-[0-9a-f]{8}\\.json$`),
    );
    expect(JSON.parse(fs.readFileSync(first, 'utf8')).sessionId).toBe('one');
  });

  // 【補足】<pid>.json に「新しいスキーマ版のレコード」「別の PID 名前空間（別コンテナ等）のレコード」
  // 「シンボリックリンク」がある場合、それを置き換えず別名で書く。inode 番号（ino）が変わらないことで、
  // 元のファイルに一切手を付けていないことを確かめる。シンボリックリンクを辿って書くと
  // リンク先（ここでは /dev/null、攻撃なら任意のファイル）を壊しうるため。
  it('will not replace a newer schema, another namespace, or a symlink', async () => {
    const shared = `${process.pid}.json`;
    for (const setup of [
      () => plant(shared, { ...ownRecord(), schemaVersion: 2 }),
      () => plant(shared, { ...ownRecord({ sessionId: 'x' }), pidNs: -1 }),
      ...(isPosix
        ? [
            () => {
              fs.mkdirSync(dir, { recursive: true });
              fs.symlinkSync('/dev/null', path.join(dir, shared));
            },
          ]
        : []),
    ]) {
      fs.rmSync(dir, { recursive: true, force: true });
      setup();
      const before = fs.lstatSync(path.join(dir, shared));
      const written = await writeOwnRecord(dir, ownRecord());
      expect(path.basename(written)).not.toBe(shared);
      expect(fs.lstatSync(path.join(dir, shared)).ino).toBe(before.ino);
    }
  });

  it.runIf(isLinux)(
    // 【補足】同じ PID を以前使っていた別プロセス（開始トークンが違う）が残したレコードは、もう死んでいるので置き換えてよい。
    // Linux の開始トークンは「ブート ID:プロセス開始時刻（ticks）」の形式で、ticks を 1 ずらして別プロセスを装う。
    'replaces a record left by an earlier process that had this PID',
    async () => {
      const token = readProcStartToken(process.pid)!;
      const [boot, ticks] = token.split(':');
      plant(`${process.pid}.json`, {
        ...ownRecord({ sessionId: 'predecessor' }),
        procStart: `${boot}:${Number(ticks) + 1}`,
      });
      const written = await writeOwnRecord(dir, ownRecord());
      expect(path.basename(written)).toBe(`${process.pid}.json`);
    },
  );

  // 【補足】途中で切れた（torn）壊れた JSON は誰のものとも判断できない残骸なので置き換える。
  it('replaces a torn file at the PID-keyed name', async () => {
    plant(`${process.pid}.json`, '{"schemaVersion":1,"pid"');
    const written = await writeOwnRecord(dir, ownRecord());
    expect(path.basename(written)).toBe(`${process.pid}.json`);
  });
});

describe('removeOwnRecord', () => {
  // 【補足】削除時はファイルの中身の sessionId を確認し、自分のものでなければ（同じパスに他セッションが
  // 書き直していた場合など）消さない。同期版 removeOwnRecordSync も同様。存在しないファイルの削除はエラーにしない。
  it('removes only the record for its own session id', async () => {
    const written = await writeOwnRecord(dir, ownRecord());
    await removeOwnRecord(written, 'someone-else');
    expect(fs.existsSync(written)).toBe(true);
    removeOwnRecordSync(written, 'someone-else');
    expect(fs.existsSync(written)).toBe(true);
    await removeOwnRecord(written, 'own');
    expect(fs.existsSync(written)).toBe(false);
    await expect(removeOwnRecord(written, 'own')).resolves.toBeUndefined();
  });
});

describe('readLiveSessionRecords', () => {
  // 【補足】様々な「生存とは見なせない」レコード（ファイル名と pid の不一致、先頭ゼロ、無関係なファイル、
  // 存在しない pid、別名前空間、新スキーマ、巨大ファイル（70KB 超）、別ブート）を置き、
  // 生存中の 2 件だけが startedAt の新しい順で返ることを確認する。読み取りは副作用なし（ファイルを消さない）。
  // dead の pid（2^22 + 7）は Linux の PID 上限（2^22）を超えるため、存在しないプロセスとして使える。
  it('lists live records newest first, and deletes nothing it skips', async () => {
    const dead = 2 ** 22 + 7;
    await writeOwnRecord(dir, ownRecord({ sessionId: 'older', startedAt: 1 }));
    await writeOwnRecord(dir, ownRecord({ sessionId: 'newer', startedAt: 2 }));
    plant('999999.json', ownRecord({ sessionId: 'name-mismatch' }));
    plant(`00${process.pid}.json`, ownRecord({ sessionId: 'padded' }));
    plant('2026-notes.json', ownRecord({ sessionId: 'notes', pid: 2026 }));
    plant(`${dead}.json`, {
      ...ownRecord({ sessionId: 'dead', pid: dead }),
      procStart: null,
    });
    plant(`${process.pid}-aaaaaaaa.json`, {
      ...ownRecord({ sessionId: 'other-namespace' }),
      pidNs: -1,
    });
    plant(`${process.pid}-bbbbbbbb.json`, {
      ...ownRecord({ sessionId: 'newer-schema' }),
      schemaVersion: 2,
    });
    plant(
      `${process.pid}-cccccccc.json`,
      JSON.stringify({
        ...ownRecord({ sessionId: 'huge' }),
        pad: 'x'.repeat(70_000),
      }),
    );
    if (isLinux) {
      plant(`${process.pid}-dddddddd.json`, {
        ...ownRecord({ sessionId: 'other-boot' }),
        procStart: `not-${readLocalBootId()}:1`,
      });
    }
    const before = fs.readdirSync(dir).sort();

    const live = await readLiveSessionRecords(dir);

    expect(live.map((r) => r.sessionId)).toEqual(['newer', 'older']);
    expect(fs.readdirSync(dir).sort()).toEqual(before);
  });

  // 【補足】レコード全体は捨てずに、不正な kind・空の ipcPath/ipcToken の項目だけ取り除く。
  // 一方、形式として正しい未知の kind（将来追加される種類）はそのまま残す（前方互換性）。
  it('drops a malformed kind and an empty inbox, and keeps a kind it does not know', async () => {
    plant(`${process.pid}-11111111.json`, {
      ...ownRecord({ sessionId: 'bad-kind' }),
      kind: 'Not A Kind',
      ipcPath: '',
      ipcToken: '',
    });
    plant(`${process.pid}-22222222.json`, {
      ...ownRecord({ sessionId: 'future-kind' }),
      kind: 'voice-relay',
    });
    const live = await readLiveSessionRecords(dir);
    const bad = live.find((r) => r.sessionId === 'bad-kind')!;
    expect(bad).not.toHaveProperty('kind');
    expect(bad).not.toHaveProperty('ipcPath');
    expect(bad).not.toHaveProperty('ipcToken');
    expect(live.find((r) => r.sessionId === 'future-kind')?.kind).toBe(
      'voice-relay',
    );
  });

  // 【補足】登録簿ディレクトリが無いのは「誰もいない」だけなので、エラーではなく空配列。
  it('reads a missing directory as nobody', async () => {
    await expect(readLiveSessionRecords(dir)).resolves.toEqual([]);
  });
});

describe('resolveQwenHome', () => {
  const saved = process.env['QWEN_HOME'];
  afterEach(() => {
    if (saved === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = saved;
  });

  // 【補足】QWEN_HOME の解決順序: 引数で明示 → 環境変数 QWEN_HOME → ~/.qwen。Qwen Code 本体と同じ場所を
  // 見ないと互いのレコードを発見できないため、この順序は本体と一致している必要がある。
  it('prefers an explicit home, then QWEN_HOME, then ~/.qwen', () => {
    process.env['QWEN_HOME'] = '/from/env';
    expect(resolveQwenHome('/explicit')).toBe(path.resolve('/explicit'));
    expect(resolveQwenHome()).toBe(path.resolve('/from/env'));
    delete process.env['QWEN_HOME'];
    expect(resolveQwenHome()).toBe(path.join(os.homedir(), '.qwen'));
  });

  it('expands a leading ~ and resolves a relative path against the working directory', () => {
    expect(resolveQwenHome('~/alt/home')).toBe(
      path.join(os.homedir(), 'alt', 'home'),
    );
    expect(resolveQwenHome('rel/home')).toBe(path.resolve('rel/home'));
  });
});

describe('writeOwnRecord — defensive paths', () => {
  // 【補足】同じプロセス内で 2 つの書き込みを Promise.all で同時に走らせても、競合して上書きし合わず、
  // 一方が <pid>.json、他方が別名となり、それぞれ自分の内容を保持すること。
  it('gives overlapping registrations in one process a record each', async () => {
    const [a, b] = await Promise.all([
      writeOwnRecord(dir, ownRecord({ sessionId: 'a' })),
      writeOwnRecord(dir, ownRecord({ sessionId: 'b' })),
    ]);
    expect(a).not.toBe(b);
    expect([path.basename(a), path.basename(b)]).toContain(
      `${process.pid}.json`,
    );
    expect(JSON.parse(fs.readFileSync(a, 'utf8')).sessionId).toBe('a');
    expect(JSON.parse(fs.readFileSync(b, 'utf8')).sessionId).toBe('b');
    expect(
      (await readLiveSessionRecords(dir)).map((r) => r.sessionId).sort(),
    ).toEqual(['a', 'b']);
  });

  it.runIf(isPosix)(
    // 【補足】既存の登録簿ディレクトリが緩い権限（0755）なら 0700 に締め直す。
    'tightens a registry directory that already existed',
    async () => {
      fs.mkdirSync(dir, { recursive: true });
      fs.chmodSync(dir, 0o755);
      await writeOwnRecord(dir, ownRecord());
      expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    },
  );

  it.runIf(arePermissionBitsEnforced())(
    // 【補足】権限 000 で読めないレコードは「壊れている」のではなく「読めなかっただけ」なので置き換えず、別名で書く。
    // root 実行などで権限ビットが効かない環境では検証できないため、arePermissionBitsEnforced() で実行可否を決める。
    'does not replace a record it merely failed to read',
    async () => {
      const shared = plant(
        `${process.pid}.json`,
        ownRecord({ sessionId: 'unreadable' }),
      );
      fs.chmodSync(shared, 0o000);
      let written: string;
      try {
        written = await writeOwnRecord(dir, ownRecord());
      } finally {
        fs.chmodSync(shared, 0o600);
      }
      expect(path.basename(written)).not.toBe(`${process.pid}.json`);
      expect(JSON.parse(fs.readFileSync(shared, 'utf8')).sessionId).toBe(
        'unreadable',
      );
    },
  );

  it.runIf(isLinux)(
    // 【補足】PID 自体は生きていても開始トークンが違う（＝PID が再利用された別プロセス）レコードと、
    // Linux なのに PID 名前空間が記録されていないレコードは、生存一覧から除外する。
    'skips a live PID whose start token does not match, and a record without a namespace',
    async () => {
      const [boot, ticks] = readProcStartToken(process.pid)!.split(':');
      plant(`${process.pid}-eeeeeeee.json`, {
        ...ownRecord({ sessionId: 'reused-pid' }),
        procStart: `${boot}:${Number(ticks) + 1}`,
      });
      plant(`${process.pid}-ffffffff.json`, {
        ...ownRecord({ sessionId: 'no-namespace' }),
        pidNs: null,
      });
      await writeOwnRecord(dir, ownRecord({ sessionId: 'own' }));
      expect(
        (await readLiveSessionRecords(dir)).map((r) => r.sessionId),
      ).toEqual(['own']);
    },
  );
});
