import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { join } from 'node:path';

// 【補足】このファイルの役割: pidfile.ts（チャネルサービスの PID ファイル ~/.qwen/channels/service.pid の読み書き）の単体テスト。
// node:fs をメモリ上の連想配列（fsStore）に置き換えた偽のファイルシステム、proper-lockfile、core のプロセス識別関数
// （起動 ID・プロセス開始トークン・PID 名前空間）をすべてモックにし、process.kill もテストごとに差し替えて、
// 「プロセスが生きているか」「同じプロセスか」「同じマシン・名前空間で書かれた記録か」の組み合わせを自由に再現する。
// 主な検証観点:
//   1. 書き込み・読み出しの往復と、Linux で識別情報が読めないときの再試行と書き込み拒否
//   2. 他マシン・他の PID 名前空間・判定不能な記録は削除しない（共有ホームで他人のサービスを壊さない）
//   3. 自分の側の死んだ記録・壊れた記録は掃除する。ロックが取れない読み出しでは掃除しない
//   4. serve と単独チャネルサービスの所有権（owner）の区別と、他者の予約を上書きしない排他作成
//   5. removeServiceInfo / removeServeServiceInfo / signalService / waitForExit の識別一致条件
// 呼び出し元: start.ts / stop.ts / status.ts / serve/run-qwen-serve.ts。

// vi.hoisted runs before vi.mock hoisting, so fsStore is available in the factory
// vi.hoisted は vi.mock の巻き上げより先に実行されるので、ファクトリーで fsStore を参照できる。
const fsStore = vi.hoisted(() => {
  const store: Record<string, string> = {};
  return store;
});
// 【補足】ファイル記述子（fd）の偽実装の状態。openSync で払い出した fd 番号とパス・フラグを対応付け、
// openedFlags で「どのフラグで開いたか」（O_NOFOLLOW 付きか等）を後から検証できるようにする。
const fsFds = vi.hoisted(() => {
  const fds = {
    next: 3,
    paths: {} as Record<number, string>,
    flags: {} as Record<number, string | number | undefined>,
    openedFlags: [] as Array<string | number | undefined>,
  };
  return fds;
});
// 【補足】Storage.getGlobalQwenDir() の戻り値（偽の ~/.qwen）。実ファイルには書かない。
// fsControls は unlink / read を失敗させるスイッチ、pidfileLock はロックの取得・解放の記録と、
// 指定回数だけ指定コードで失敗させる仕掛け。
const mockGlobalQwenDir = vi.hoisted(() => '/tmp/qwen-pidfile-test/.qwen');
const fsControls = vi.hoisted(() => ({ failUnlink: false, failRead: false }));
const pidfileLock = vi.hoisted(() => ({
  acquire: vi.fn(),
  release: vi.fn(),
  failures: 0,
  failureCode: 'ELOCKED',
}));
// 【補足】プロセス識別情報の偽の値。currentToken は対象プロセスの開始トークン、tokenReads / namespaceReads は
// 次回以降の読み取り結果を順に返すキュー（一時的な読み取り失敗 null を再現するため）、
// localBootId はこのマシンの起動 ID、pidNamespace はこのプロセスの PID 名前空間の inode 番号。
const processIdentity = vi.hoisted(() => ({
  currentToken: 'boot-id:current-start' as string | null,
  tokenReads: [] as Array<string | null>,
  localBootId: 'boot-id' as string | null,
  pidNamespace: 4026531836 as number | null,
  namespaceReads: [] as Array<number | null>,
}));

// 【補足】node:fs を fsStore ベースの偽実装に置き換える。pidfile.ts が使う関数だけを用意している。
// writeFileSync の flag 'wx' は「存在すれば EEXIST で失敗する排他作成」で、予約（reserve）の排他性の検証に使う。
// `{ ...mock, default: mock }` は名前付き import と default import の両方に対応するため。
vi.mock('node:fs', () => {
  const mock = {
    existsSync: (p: string) => p in fsStore,
    readFileSync: (p: string | number) => {
      if (typeof p === 'number') {
        const fdPath = fsFds.paths[p];
        if (!fdPath) throw new Error('EBADF');
        return fsStore[fdPath] ?? '';
      }
      if (!(p in fsStore)) throw new Error('ENOENT');
      if (fsControls.failRead) {
        const err = new Error('EACCES') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return fsStore[p];
    },
    writeFileSync: (
      p: string,
      data: string,
      options?: string | { flag?: string },
    ) => {
      const flag = typeof options === 'object' ? options.flag : undefined;
      if (flag === 'wx' && p in fsStore) {
        const err = new Error('EEXIST') as NodeJS.ErrnoException;
        err.code = 'EEXIST';
        throw err;
      }
      fsStore[p] = data;
    },
    openSync: (p: string, flags?: string | number) => {
      if (!(p in fsStore)) {
        const err = new Error('ENOENT') as NodeJS.ErrnoException;
        err.code = 'ENOENT';
        throw err;
      }
      const fd = fsFds.next++;
      fsFds.paths[fd] = p;
      fsFds.flags[fd] = flags;
      fsFds.openedFlags.push(flags);
      return fd;
    },
    closeSync: (fd: number) => {
      delete fsFds.paths[fd];
      delete fsFds.flags[fd];
    },
    ftruncateSync: (fd: number) => {
      const fdPath = fsFds.paths[fd];
      if (!fdPath) throw new Error('EBADF');
      fsStore[fdPath] = '';
    },
    writeSync: (
      fd: number,
      data: string,
      _position?: number,
      _encoding?: BufferEncoding,
    ) => {
      const fdPath = fsFds.paths[fd];
      if (!fdPath) throw new Error('EBADF');
      fsStore[fdPath] = data;
      return data.length;
    },
    mkdirSync: () => {},
    unlinkSync: (p: string) => {
      if (fsControls.failUnlink) throw new Error('EPERM');
      delete fsStore[p];
    },
    constants: {
      O_RDWR: 2,
      O_NOFOLLOW: 0x20000,
    },
  };
  return { ...mock, default: mock };
});

// 【補足】proper-lockfile の lockSync を置き換え、呼び出しを記録しつつ、failures が残っていれば
// failureCode（既定 ELOCKED = 他者が保持中）の例外を投げる。成功時は release 関数を返す。
vi.mock('proper-lockfile', () => ({
  default: {
    lockSync: (...args: unknown[]) => {
      pidfileLock.acquire(...args);
      if (pidfileLock.failures > 0) {
        pidfileLock.failures -= 1;
        const error = new Error(
          'Lock file is already being held',
        ) as NodeJS.ErrnoException;
        error.code = pidfileLock.failureCode;
        throw error;
      }
      return pidfileLock.release;
    },
  },
}));

vi.mock('@qwen-code/qwen-code-core', () => {
  // Core builds every token from the boot id, so an unreadable boot id makes
  // each read return null and degrades `isSameProcess` to a plain liveness
  // check (process-liveness.ts). Model that coupling, not a stricter one.
  // core は各トークンを起動 ID から作る。
  // 起動 ID を読めないと毎回 null になり、isSameProcess は単なる生存確認に切り替わる（process-liveness.ts）。
  // テストでも実際より厳しい条件を課さず、この関係を再現する。
  const nextToken = () =>
    processIdentity.localBootId === null
      ? null
      : processIdentity.tokenReads.length > 0
        ? processIdentity.tokenReads.shift()!
        : processIdentity.currentToken;

  return {
    Storage: {
      getGlobalQwenDir: () => mockGlobalQwenDir,
    },
    readProcStartToken: () => nextToken(),
    readLocalBootId: () => processIdentity.localBootId,
    readPidNamespaceId: () =>
      processIdentity.namespaceReads.length > 0
        ? processIdentity.namespaceReads.shift()!
        : processIdentity.pidNamespace,
    isSameProcess: (pid: number, procStart: string | null | undefined) => {
      if (!Number.isInteger(pid) || pid <= 0) return false;
      try {
        process.kill(pid, 0);
      } catch {
        return false;
      }
      const currentToken = nextToken();
      return (
        procStart == null || currentToken == null || procStart === currentToken
      );
    },
  };
});

import {
  readServiceInfo,
  writeServiceInfo,
  writeServeServiceInfo,
  reserveServeServiceInfo,
  removeServiceInfo,
  removeServeServiceInfo,
  signalService,
  waitForExit,
} from './pidfile.js';

// We need to mock process.kill for isSameProcess / signalService.
// isSameProcess と signalService のために process.kill をテスト用の実装に置き換える。
const originalKill = process.kill;
const originalPlatform = process.platform;

// 【補足】偽の ~/.qwen 配下の PID ファイルのパス。
function getPidFilePath() {
  return join(mockGlobalQwenDir, 'channels', 'service.pid');
}

/** A serve reservation another machine wrote into this shared home. */
// 共有ホームに別のマシンから書かれた serve の予約。
function seedForeignServeReservation(): string {
  const foreign = JSON.stringify({
    owner: 'serve',
    pid: 4321,
    procStart: 'foreign-boot-id:4321-start',
    pidNs: 4026532999,
    startedAt: '2026-08-26T08:35:25.541Z',
    channels: ['dingtalk'],
    servePid: 4321,
  });
  fsStore[getPidFilePath()] = foreign;
  return foreign;
}

// 【補足】各テストの前に偽ファイルシステム・ロック・識別情報をすべて初期状態に戻す。
// vi.hoisted の値はモジュール全体で共有されるオブジェクトなので、再代入ではなく中身を消して初期化する。
beforeEach(() => {
  for (const k of Object.keys(fsStore)) delete fsStore[k];
  fsFds.next = 3;
  for (const k of Object.keys(fsFds.paths)) delete fsFds.paths[Number(k)];
  for (const k of Object.keys(fsFds.flags)) delete fsFds.flags[Number(k)];
  fsFds.openedFlags.length = 0;
  fsControls.failUnlink = false;
  fsControls.failRead = false;
  pidfileLock.acquire.mockClear();
  pidfileLock.release.mockClear();
  pidfileLock.failures = 0;
  pidfileLock.failureCode = 'ELOCKED';
  processIdentity.currentToken = 'boot-id:current-start';
  processIdentity.tokenReads.length = 0;
  processIdentity.localBootId = 'boot-id';
  processIdentity.pidNamespace = 4026531836;
  processIdentity.namespaceReads.length = 0;
});

// 【補足】偽タイマー、process.kill、process.platform（defineProperty で書き換えたもの）を元に戻す。
afterEach(() => {
  vi.useRealTimers();
  process.kill = originalKill;
  Object.defineProperty(process, 'platform', { value: originalPlatform });
});

describe('writeServiceInfo + readServiceInfo', () => {
  // 【補足】単独サービスとして書いた情報（pid, owner='channel', channels, startedAt, procStart）を読み戻せることを検証する。
  it('writes and reads back service info for a live process', () => {
    // Mock process.kill(pid, 0) to indicate alive
    // process.kill(pid, 0) がプロセスの生存を示すように差し替える。
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    process.kill = vi.fn(() => true) as any;

    writeServiceInfo(['telegram', 'dingtalk']);
    const info = readServiceInfo();

    expect(info).not.toBeNull();
    expect(info!.pid).toBe(process.pid);
    expect(info!.owner).toBe('channel');
    expect(info!.channels).toEqual(['telegram', 'dingtalk']);
    expect(info!.startedAt).toBeTruthy();
    expect(JSON.parse(fsStore[getPidFilePath()]!)).toMatchObject({
      procStart: 'boot-id:current-start',
    });
  });

  // 【補足】Linux でプロセス開始トークンの読み取りが一時的に失敗（null）しても、再試行して得た値で書き込むことを検証する。
  it('retries a transient Linux process-token read before writing', () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    processIdentity.tokenReads.push(null, 'boot-id:recovered-start');

    writeServiceInfo(['dingtalk']);

    expect(JSON.parse(fsStore[getPidFilePath()]!)).toMatchObject({
      procStart: 'boot-id:recovered-start',
    });
  });

  // 【補足】Linux で再試行してもトークンが読めなければ書き込みを拒否する。トークンのない記録は
  // PID が再利用された別プロセスと区別できず、なりすまされ得る（impersonable）ため。
  it('refuses to write an impersonable Linux pidfile', () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    processIdentity.tokenReads.push(null, null);

    expect(() => writeServiceInfo(['dingtalk'])).toThrow('process start token');
    expect(getPidFilePath() in fsStore).toBe(false);
  });

  // 【補足】起動 ID が読めない（＝トークンも作れない）Linux 環境でも書き込みを拒否することを検証する。
  it('refuses to write a Linux pidfile while the boot id is unreadable', () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    processIdentity.localBootId = null;

    expect(() => writeServiceInfo(['dingtalk'])).toThrow('process start token');
    expect(getPidFilePath() in fsStore).toBe(false);
  });

  // 【補足】PID 名前空間 ID の一時的な読み取り失敗は再試行し、得た値（pidNs）を記録することを検証する。
  it('retries a transient Linux PID namespace read before writing', () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    processIdentity.namespaceReads.push(null);

    writeServiceInfo(['dingtalk']);

    expect(JSON.parse(fsStore[getPidFilePath()]!)).toMatchObject({
      pidNs: 4026531836,
    });
  });

  // 【補足】Linux で PID 名前空間 ID が読めない場合、単独・serve 予約・serve 更新のいずれの書き込みも拒否する。
  // 名前空間が記録されないと、後で「自分の側の記録か」を判定できず回収（reclaim）不能になるため。
  it('refuses to write an unreclaimable Linux pidfile', () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    processIdentity.pidNamespace = null;

    for (const create of [
      () => writeServiceInfo(['dingtalk']),
      () => reserveServeServiceInfo({ channels: ['dingtalk'], servePid: 4321 }),
      () => writeServeServiceInfo({ channels: ['dingtalk'], servePid: 4321 }),
    ]) {
      expect(create).toThrow('PID namespace id');
      expect(getPidFilePath() in fsStore).toBe(false);
    }
  });

  // 【補足】Linux 以外（macOS 等）には PID 名前空間がないので、pidNs: null で書き込みを続けることを検証する。
  it('keeps writing a namespace-less pidfile on non-Linux platforms', () => {
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    processIdentity.pidNamespace = null;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    process.kill = vi.fn(() => true) as any;

    writeServiceInfo(['dingtalk']);

    expect(JSON.parse(fsStore[getPidFilePath()]!)).toMatchObject({
      pidNs: null,
    });
    expect(readServiceInfo()).toMatchObject({ pidNs: null });
  });

  // 【補足】Linux 以外でトークンが取れない場合も procStart: null で書き込み、読み出せることを検証する（従来の動作を維持）。
  it('keeps the tokenless fallback on non-Linux platforms', () => {
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    processIdentity.currentToken = null;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    process.kill = vi.fn(() => true) as any;

    writeServiceInfo(['dingtalk']);

    expect(JSON.parse(fsStore[getPidFilePath()]!)).toMatchObject({
      procStart: null,
    });
    expect(readServiceInfo()).toMatchObject({ procStart: null });
  });

  // 【補足】PID は生きているが開始トークンが記録と違う（PID が別プロセスに再利用された）場合、
  // 記録は古いものとして削除し null を返すことを検証する。
  it('cleans up a pidfile when the live PID belongs to a different process incarnation', () => {
    const filePath = getPidFilePath();
    fsStore[filePath] = JSON.stringify({
      pid: 1234,
      procStart: 'boot-id:old-start',
      startedAt: '2026-08-26T08:35:25.541Z',
      channels: ['dingtalk'],
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    process.kill = vi.fn(() => true) as any;

    expect(readServiceInfo()).toBeNull();
    expect(filePath in fsStore).toBe(false);
  });

  // 【補足】書き込み時にトークンと PID 名前空間の両方を記録することを検証する。
  it('records the writer PID namespace alongside the process token', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    process.kill = vi.fn(() => true) as any;

    writeServiceInfo(['dingtalk']);

    expect(JSON.parse(fsStore[getPidFilePath()]!)).toMatchObject({
      procStart: 'boot-id:current-start',
      pidNs: 4026531836,
    });
  });

  // 【補足】起動 ID が違う（別マシンが共有ホームに書いた）記録は、こちらからは生死を判定できないので
  // null を返すが削除はしないことを検証する。以下 3 つのテストも同じ「他者の記録は消さない」方針の確認。
  it('keeps a pidfile another machine wrote into this shared home', () => {
    const filePath = getPidFilePath();
    fsStore[filePath] = JSON.stringify({
      pid: 1234,
      procStart: 'foreign-boot-id:old-start',
      pidNs: 4026531836,
      startedAt: '2026-08-26T08:35:25.541Z',
      channels: ['dingtalk'],
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    process.kill = vi.fn(() => true) as any;

    expect(readServiceInfo()).toBeNull();
    expect(filePath in fsStore).toBe(true);
  });

  // 【補足】同じマシンでも別の PID 名前空間（別コンテナ等）で書かれた記録は削除しないことを検証する。
  it('keeps a pidfile another PID namespace wrote on this machine', () => {
    const filePath = getPidFilePath();
    fsStore[filePath] = JSON.stringify({
      pid: 1234,
      procStart: 'boot-id:old-start',
      pidNs: 4026532999,
      startedAt: '2026-08-26T08:35:25.541Z',
      channels: ['dingtalk'],
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    process.kill = vi.fn(() => true) as any;

    expect(readServiceInfo()).toBeNull();
    expect(filePath in fsStore).toBe(true);
  });

  // 【補足】別名前空間の記録の PID が、たまたまこちらの生きているプロセスと一致しトークンまで一致しても、
  // 名前空間が違えば別物として扱い削除しないことを検証する。
  it('keeps a foreign-namespace record whose PID collides with a live local process', () => {
    const filePath = getPidFilePath();
    fsStore[filePath] = JSON.stringify({
      pid: 1234,
      procStart: 'boot-id:current-start',
      pidNs: 4026532999,
      startedAt: '2026-08-26T08:35:25.541Z',
      channels: ['dingtalk'],
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    process.kill = vi.fn(() => true) as any;

    expect(readServiceInfo()).toBeNull();
    expect(filePath in fsStore).toBe(true);
  });

  // 【補足】こちらの起動 ID が読めない間は、トークン付きの記録が自分の側のものか判定できないので削除しないことを検証する。
  it('keeps a tokenized pidfile while the local boot id is unreadable', () => {
    const filePath = getPidFilePath();
    processIdentity.localBootId = null;
    fsStore[filePath] = JSON.stringify({
      pid: 1234,
      procStart: 'boot-id:old-start',
      startedAt: '2026-08-26T08:35:25.541Z',
      channels: ['dingtalk'],
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    process.kill = vi.fn(() => true) as any;

    expect(readServiceInfo()).toBeNull();
    expect(filePath in fsStore).toBe(true);
  });

  // 【補足】名前空間もトークンもない記録（非 Linux や旧形式）は、プロセスが死んでいれば（ESRCH）掃除することを検証する。
  it('sweeps a dead record written without a PID namespace or token', () => {
    const filePath = getPidFilePath();
    processIdentity.pidNamespace = null;
    fsStore[filePath] = JSON.stringify({
      pid: 1234,
      procStart: null,
      pidNs: null,
      startedAt: '2026-08-26T08:35:25.541Z',
      channels: ['dingtalk'],
    });
    process.kill = vi.fn(() => {
      throw new Error('ESRCH');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    }) as any;

    expect(readServiceInfo()).toBeNull();
    expect(filePath in fsStore).toBe(false);
  });

  // 【補足】こちらの PID 名前空間が読めない間は、プロセスが死んで見えても別名前空間の記録は削除しないことを検証する。
  it('keeps a tokenized pidfile while the local PID namespace is unreadable', () => {
    const filePath = getPidFilePath();
    processIdentity.pidNamespace = null;
    fsStore[filePath] = JSON.stringify({
      pid: 1234,
      procStart: 'boot-id:old-start',
      pidNs: 4026532999,
      startedAt: '2026-08-26T08:35:25.541Z',
      channels: ['dingtalk'],
    });
    process.kill = vi.fn(() => {
      throw new Error('ESRCH');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    }) as any;

    expect(readServiceInfo()).toBeNull();
    expect(filePath in fsStore).toBe(true);
  });

  // 【補足】古い記録の掃除は PID ファイルのロック内で行い（realpath: false 指定）、最後に 1 回だけ解放することを検証する。
  // 複数プロセスが同時に掃除・書き込みして競合するのを防ぐため。
  it('serializes stale cleanup through the shared pidfile lock', () => {
    const filePath = getPidFilePath();
    fsStore[filePath] = JSON.stringify({
      pid: 1234,
      procStart: 'boot-id:old-start',
      startedAt: '2026-08-26T08:35:25.541Z',
      channels: ['dingtalk'],
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    process.kill = vi.fn(() => true) as any;

    expect(readServiceInfo()).toBeNull();
    expect(pidfileLock.acquire).toHaveBeenCalledWith(
      filePath,
      expect.objectContaining({ realpath: false }),
    );
    expect(pidfileLock.release).toHaveBeenCalledOnce();
  });

  // 【補足】ロック競合（ELOCKED）が 2 回続いても再試行し、3 回目で取得して読み出せることを検証する。
  it('retries brief synchronous pidfile lock contention', () => {
    const filePath = getPidFilePath();
    fsStore[filePath] = JSON.stringify({
      pid: 1234,
      procStart: 'boot-id:current-start',
      startedAt: '2026-08-26T08:35:25.541Z',
      channels: ['dingtalk'],
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    process.kill = vi.fn(() => true) as any;
    pidfileLock.failures = 2;

    expect(readServiceInfo()).toMatchObject({ pid: 1234 });
    expect(pidfileLock.acquire).toHaveBeenCalledTimes(3);
    expect(pidfileLock.release).toHaveBeenCalledOnce();
  });

  // 【補足】ロックが競合以外の理由（EACCES = 権限なし）で取れない場合、読み出しはロックなしで続行することを検証する
  // （状態表示などの読み取りだけはできるようにする）。
  it('degrades to an unlocked read when the lock cannot be taken', () => {
    const filePath = getPidFilePath();
    fsStore[filePath] = JSON.stringify({
      pid: 1234,
      procStart: 'boot-id:current-start',
      startedAt: '2026-08-26T08:35:25.541Z',
      channels: ['dingtalk'],
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    process.kill = vi.fn(() => true) as any;
    pidfileLock.failures = 1;
    pidfileLock.failureCode = 'EACCES';

    expect(readServiceInfo()).toMatchObject({ pid: 1234 });
    expect(pidfileLock.acquire).toHaveBeenCalledOnce();
    expect(pidfileLock.release).not.toHaveBeenCalled();
  });

  // 【補足】ロックなしの読み出しでは、壊れた記録でも削除しないことを検証する（ロックなしで消すと他者の書き込みと競合する）。
  it('never sweeps a stale or corrupt record from the unlocked fallback', () => {
    const filePath = getPidFilePath();
    fsStore[filePath] = 'not-json!!!';
    pidfileLock.failures = 1;
    pidfileLock.failureCode = 'EACCES';

    expect(readServiceInfo()).toBeNull();
    expect(filePath in fsStore).toBe(true);
  });

  // 【補足】書き込みではロック失敗をそのまま例外として伝え、ファイルを作らないことを検証する。
  it('keeps throwing lock failures on the write path', () => {
    pidfileLock.failures = 1;
    pidfileLock.failureCode = 'EACCES';

    let thrown: NodeJS.ErrnoException | undefined;
    try {
      writeServiceInfo(['dingtalk']);
    } catch (error) {
      thrown = error as NodeJS.ErrnoException;
    }

    expect(thrown?.code).toBe('EACCES');
    expect(getPidFilePath() in fsStore).toBe(false);
  });

  // 【補足】開始トークンのない旧形式の記録でも、プロセスが生きていれば有効として返し削除しないことを検証する（後方互換）。
  it('keeps legacy live pidfiles that do not carry a process-start token', () => {
    const filePath = getPidFilePath();
    fsStore[filePath] = JSON.stringify({
      pid: 1234,
      startedAt: '2026-08-26T08:35:25.541Z',
      channels: ['dingtalk'],
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    process.kill = vi.fn(() => true) as any;

    expect(readServiceInfo()).toMatchObject({
      pid: 1234,
      channels: ['dingtalk'],
    });
    expect(filePath in fsStore).toBe(true);
  });

  // 【補足】owner のない旧形式の記録は単独のチャネルサービス（owner: 'channel'）として扱うことを検証する。
  it('treats legacy pidfiles without owner as standalone channel services', () => {
    const filePath = getPidFilePath();
    fsStore[filePath] = JSON.stringify({
      pid: 1234,
      startedAt: new Date().toISOString(),
      channels: ['telegram'],
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    process.kill = vi.fn(() => true) as any;

    const info = readServiceInfo();

    expect(info).toMatchObject({
      pid: 1234,
      owner: 'channel',
      channels: ['telegram'],
    });
  });

  // 【補足】qwen serve 所有の記録（pid = servePid、workerPid 付き）を書き、読み戻せることを検証する。
  it('writes and reads serve-owned service info for a live serve process', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    process.kill = vi.fn(() => true) as any;

    writeServeServiceInfo({
      channels: ['telegram', 'feishu'],
      servePid: 4321,
      workerPid: 8765,
    });
    const info = readServiceInfo();

    expect(info).toMatchObject({
      pid: 4321,
      owner: 'serve',
      servePid: 4321,
      workerPid: 8765,
      channels: ['telegram', 'feishu'],
    });
    expect(JSON.parse(fsStore[getPidFilePath()]!)).toMatchObject({
      procStart: 'boot-id:current-start',
      pidNs: 4026531836,
    });
  });

  // 【補足】複数ワークスペースのワーカー情報（workers 配列）を保存・復元できることを検証する。
  it('round-trips multi-workspace worker metadata', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    process.kill = vi.fn(() => true) as any;
    const workers = [
      {
        workspaceId: 'primary',
        workspaceCwd: '/work/primary',
        channels: ['telegram'],
        workerPid: 8765,
      },
      {
        workspaceId: 'secondary',
        workspaceCwd: '/work/secondary',
        channels: ['feishu'],
      },
    ];

    writeServeServiceInfo({
      channels: ['telegram', 'feishu'],
      servePid: 4321,
      workerPid: 8765,
      workers,
    });

    expect(readServiceInfo()).toMatchObject({ workers });
  });

  // 【補足】serve の予約（reserve）を同じ servePid の書き込みでワーカー情報付きに更新できることを検証する。
  // 既存ファイルの更新は O_RDWR | O_NOFOLLOW（2 | 0x20000）で開き、シンボリックリンク経由の書き換えを防いでいることも確認する。
  it('updates a matching serve-owned reservation with worker metadata', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    process.kill = vi.fn(() => true) as any;

    reserveServeServiceInfo({
      channels: ['telegram'],
      servePid: 4321,
    });
    writeServeServiceInfo({
      channels: ['telegram'],
      servePid: 4321,
      workerPid: 8765,
    });

    expect(readServiceInfo()).toMatchObject({
      owner: 'serve',
      pid: 4321,
      servePid: 4321,
      workerPid: 8765,
      channels: ['telegram'],
    });
    expect(JSON.parse(fsStore[getPidFilePath()]!)).toMatchObject({
      procStart: 'boot-id:current-start',
    });
    expect(fsFds.openedFlags).toContain(2 | 0x20000);
  });

  // 【補足】予約後にトークンの読み取り値が変わっても、更新時は予約時のトークンを保持することを検証する。
  it('preserves the reservation token when serve metadata changes', () => {
    processIdentity.currentToken = 'boot-id:original-start';
    reserveServeServiceInfo({ channels: ['dingtalk'], servePid: 4321 });
    processIdentity.currentToken = 'boot-id:recycled-start';

    writeServeServiceInfo({
      channels: ['dingtalk'],
      servePid: 4321,
      workerPid: 8765,
    });

    expect(JSON.parse(fsStore[getPidFilePath()]!)).toMatchObject({
      procStart: 'boot-id:original-start',
      workerPid: 8765,
    });
  });

  // 【補足】トークンのない旧形式の serve 予約を更新するとき、Linux ではトークンを再試行して取得し補完（backfill）することを検証する。
  it('retries before backfilling a legacy Linux serve reservation', () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    fsStore[getPidFilePath()] = JSON.stringify({
      owner: 'serve',
      pid: 4321,
      servePid: 4321,
      startedAt: '2026-08-26T08:35:25.541Z',
      channels: ['dingtalk'],
    });
    processIdentity.tokenReads.push(null, 'boot-id:recovered-start');

    writeServeServiceInfo({
      channels: ['dingtalk'],
      servePid: 4321,
      workerPid: 8765,
    });

    expect(JSON.parse(fsStore[getPidFilePath()]!)).toMatchObject({
      procStart: 'boot-id:recovered-start',
      workerPid: 8765,
    });
  });

  // 【補足】偽タイマーで時刻を進めても、ワーカー情報の更新で予約時の startedAt は変わらないことを検証する。
  it('preserves the serve reservation start time when worker metadata changes', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-01T01:00:00.000Z'));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    process.kill = vi.fn(() => true) as any;

    reserveServeServiceInfo({
      channels: ['telegram'],
      servePid: 4321,
    });
    vi.setSystemTime(new Date('2026-07-01T01:05:00.000Z'));
    writeServeServiceInfo({
      channels: ['telegram'],
      servePid: 4321,
      workerPid: 8765,
    });

    expect(readServiceInfo()).toMatchObject({
      owner: 'serve',
      pid: 4321,
      servePid: 4321,
      workerPid: 8765,
      channels: ['telegram'],
      startedAt: '2026-07-01T01:00:00.000Z',
    });
  });

  // 【補足】単独チャネルサービスの記録を serve の更新で上書きできない（所有者が違う）ことを検証する。
  it('does not let serve metadata updates overwrite standalone pidfiles', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    process.kill = vi.fn(() => true) as any;

    writeServiceInfo(['telegram']);

    expect(() =>
      writeServeServiceInfo({
        channels: ['telegram'],
        servePid: 4321,
        workerPid: 8765,
      }),
    ).toThrow('Channel service pidfile is owned by another process.');
    expect(readServiceInfo()).toMatchObject({
      owner: 'channel',
      pid: process.pid,
      channels: ['telegram'],
    });
    expect(JSON.parse(fsStore[getPidFilePath()]!)).toMatchObject({
      procStart: 'boot-id:current-start',
    });
  });

  // 【補足】別の serve プロセス（servePid が違う）の予約を上書きできないことを検証する。
  it('does not let one serve process overwrite another serve reservation', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    process.kill = vi.fn(() => true) as any;

    reserveServeServiceInfo({
      channels: ['telegram'],
      servePid: 4321,
    });

    expect(() =>
      writeServeServiceInfo({
        channels: ['telegram'],
        servePid: 9999,
        workerPid: 8765,
      }),
    ).toThrow('Channel service pidfile is owned by another process.');
    expect(readServiceInfo()).toMatchObject({
      owner: 'serve',
      pid: 4321,
      servePid: 4321,
      channels: ['telegram'],
    });
  });

  // 【補足】別マシンの serve 予約と servePid が偶然一致しても、上書きしないことを検証する。
  it('does not let a colliding serve pid overwrite a foreign reservation', () => {
    const reserved = seedForeignServeReservation();

    expect(() =>
      writeServeServiceInfo({
        channels: ['telegram'],
        servePid: 4321,
        workerPid: 8765,
      }),
    ).toThrow('Channel service pidfile is owned by another process.');
    expect(fsStore[getPidFilePath()]).toBe(reserved);
  });

  // 【補足】壊れた記録は所有者を判定できないので、serve の更新では上書きせず EEXIST の例外にすることを検証する。
  it('does not let serve metadata updates overwrite corrupt pidfiles', () => {
    const filePath = getPidFilePath();
    fsStore[filePath] = 'not-json!!!';

    let thrown: NodeJS.ErrnoException | undefined;
    try {
      writeServeServiceInfo({
        channels: ['telegram'],
        servePid: 4321,
        workerPid: 8765,
      });
    } catch (err) {
      thrown = err as NodeJS.ErrnoException;
    }

    expect(thrown).toBeDefined();
    expect(thrown?.code).toBe('EEXIST');
    expect(thrown?.message).toBe(
      'Channel service pidfile is owned by another process.',
    );
    expect(fsStore[filePath]).toBe('not-json!!!');
  });

  // 【補足】serve の予約は排他作成（'wx'）で行い、既に予約があれば 2 つ目の予約は EEXIST で失敗することを検証する。
  it('reserves serve-owned service info with exclusive create', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    process.kill = vi.fn(() => true) as any;

    reserveServeServiceInfo({
      channels: ['telegram'],
      servePid: 4321,
    });

    expect(JSON.parse(fsStore[getPidFilePath()]!)).toMatchObject({
      pidNs: 4026531836,
    });
    expect(() =>
      reserveServeServiceInfo({
        channels: ['telegram'],
        servePid: 5678,
      }),
    ).toThrow('EEXIST');
    expect(readServiceInfo()).toMatchObject({
      owner: 'serve',
      pid: 4321,
      servePid: 4321,
      channels: ['telegram'],
    });
  });

  // 【補足】serve の予約がある状態で単独の qwen channel start を起動しても上書きできない（二重起動防止）ことを検証する。
  it('does not let standalone startup overwrite a serve-owned reservation', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    process.kill = vi.fn(() => true) as any;

    reserveServeServiceInfo({
      channels: ['telegram'],
      servePid: 4321,
    });

    expect(() => writeServiceInfo(['telegram'])).toThrow('EEXIST');
    expect(readServiceInfo()).toMatchObject({
      owner: 'serve',
      pid: 4321,
      servePid: 4321,
      channels: ['telegram'],
    });
  });

  // 【補足】判定不能な（別名前空間の）記録が作成を妨げている場合、channel_service_conflict のエラーにファイルパスと
  // 「削除すれば解決する」旨を含め、運用者が対処できるようにすることを検証する。記録自体は削除しない。
  it('names the unverifiable record blocking an exclusive create', () => {
    const filePath = getPidFilePath();
    fsStore[filePath] = JSON.stringify({
      pid: 1234,
      procStart: 'boot-id:old-start',
      pidNs: 4026532999,
      startedAt: '2026-08-26T08:35:25.541Z',
      channels: ['dingtalk'],
    });
    process.kill = vi.fn(() => {
      throw new Error('ESRCH');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    }) as any;

    for (const create of [
      () => writeServiceInfo(['dingtalk']),
      () => reserveServeServiceInfo({ channels: ['dingtalk'], servePid: 4321 }),
    ]) {
      let thrown: NodeJS.ErrnoException | undefined;
      try {
        create();
      } catch (err) {
        thrown = err as NodeJS.ErrnoException;
      }

      expect(thrown?.code).toBe('channel_service_conflict');
      expect(thrown?.message).toContain(filePath);
      expect(thrown?.message).toContain('delete');
    }

    expect(filePath in fsStore).toBe(true);
  });

  // 【補足】自分の側の死んだプロセスの記録は、新しい書き込みで置き換えられることを検証する。
  it('replaces a dead local record blocking an exclusive create', () => {
    const filePath = getPidFilePath();
    fsStore[filePath] = JSON.stringify({
      owner: 'channel',
      pid: 1234,
      procStart: 'boot-id:current-start',
      pidNs: 4026531836,
      startedAt: '2026-08-26T08:35:25.541Z',
      channels: ['dingtalk'],
    });
    process.kill = vi.fn((pid: number) => {
      if (pid === 1234) throw new Error('ESRCH');
      return true;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    }) as any;

    writeServiceInfo(['telegram']);

    expect(JSON.parse(fsStore[filePath]!)).toMatchObject({
      owner: 'channel',
      pid: process.pid,
      channels: ['telegram'],
    });
  });

  // 【補足】pid: 0 などの不正な記録も置き換えられることを検証する。
  it('replaces an invalid local record blocking an exclusive create', () => {
    const filePath = getPidFilePath();
    fsStore[filePath] = JSON.stringify({
      pid: 0,
      startedAt: '2026-08-26T08:35:25.541Z',
      channels: ['dingtalk'],
    });

    writeServiceInfo(['telegram']);

    expect(JSON.parse(fsStore[filePath]!)).toMatchObject({
      pid: process.pid,
      channels: ['telegram'],
    });
  });

  // 【補足】ファイルがなければロックも取らずに null を返すことを検証する。
  it('returns null when no PID file exists', () => {
    const info = readServiceInfo();
    expect(info).toBeNull();
    expect(pidfileLock.acquire).not.toHaveBeenCalled();
  });

  // 【補足】JSON として読めない記録は削除して null を返すことを検証する。
  it('cleans up and returns null for corrupt PID file', () => {
    const filePath = getPidFilePath();
    fsStore[filePath] = 'not-json!!!';

    const info = readServiceInfo();
    expect(info).toBeNull();
    // File should be cleaned up
    // ファイルが片付けられたことを確認する。
    expect(filePath in fsStore).toBe(false);
  });

  // 【補足】権限エラー（EACCES）で読めないファイルは、中身を確認できないので削除しないことを検証する。
  it('leaves an unreadable pidfile in place and returns null', () => {
    const filePath = getPidFilePath();
    fsStore[filePath] = JSON.stringify({
      owner: 'channel',
      pid: process.pid,
      procStart: 'boot-id:current-start',
      pidNs: 4026531836,
      startedAt: '2026-08-26T08:35:25.541Z',
      channels: ['dingtalk'],
    });
    fsControls.failRead = true;

    expect(readServiceInfo()).toBeNull();
    expect(filePath in fsStore).toBe(true);
  });

  // 【補足】pid: 0 の記録は削除し、process.kill も呼ばないことを検証する。
  // process.kill(0, ...) はプロセスグループ全体へのシグナルになり危険なため。
  it('cleans up and returns null for a pidfile with pid 0', () => {
    const filePath = getPidFilePath();
    fsStore[filePath] = JSON.stringify({
      pid: 0,
      startedAt: new Date().toISOString(),
      channels: ['telegram'],
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    process.kill = vi.fn(() => true) as any;

    const info = readServiceInfo();

    expect(info).toBeNull();
    expect(process.kill).not.toHaveBeenCalled();
    expect(filePath in fsStore).toBe(false);
  });

  // 【補足】形式が不正な記録（負・小数・文字列の pid、不正な日付、channels や procStart・pidNs・workers の型違い）は
  // すべて生死確認（process.kill）をせずに削除して null を返すことを検証する。
  it('cleans up and returns null for malformed service info', () => {
    const filePath = getPidFilePath();
    const invalidPidfiles = [
      { pid: -1, startedAt: new Date().toISOString(), channels: ['telegram'] },
      { pid: 1.5, startedAt: new Date().toISOString(), channels: ['telegram'] },
      {
        pid: '1234',
        startedAt: new Date().toISOString(),
        channels: ['telegram'],
      },
      { pid: 1234, startedAt: 'not-a-date', channels: ['telegram'] },
      { pid: 1234, startedAt: new Date().toISOString(), channels: 'telegram' },
      { pid: 1234, startedAt: new Date().toISOString(), channels: [42] },
      {
        pid: 1234,
        procStart: 42,
        startedAt: new Date().toISOString(),
        channels: ['telegram'],
      },
      {
        pid: 1234,
        procStart: {},
        startedAt: new Date().toISOString(),
        channels: ['telegram'],
      },
      {
        pid: 1234,
        pidNs: 'foreign',
        startedAt: new Date().toISOString(),
        channels: ['telegram'],
      },
      {
        pid: 1234,
        startedAt: new Date().toISOString(),
        channels: [],
        workers: 'invalid',
      },
      {
        pid: 1234,
        startedAt: new Date().toISOString(),
        channels: [],
        workers: [{}],
      },
      {
        pid: 1234,
        startedAt: new Date().toISOString(),
        channels: [],
        workers: [{ channels: [], workspaceId: 42 }],
      },
      {
        pid: 1234,
        startedAt: new Date().toISOString(),
        channels: [],
        workers: [{ channels: [], workerPid: 0 }],
      },
    ];

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    process.kill = vi.fn(() => true) as any;

    for (const info of invalidPidfiles) {
      fsStore[filePath] = JSON.stringify(info);
      expect(readServiceInfo()).toBeNull();
      expect(filePath in fsStore).toBe(false);
    }

    expect(process.kill).not.toHaveBeenCalled();
  });

  // 【補足】書き込んだ後にプロセスが終了した（kill が ESRCH）場合、読み出しで null を返すことを検証する。
  it('cleans up and returns null for stale PID (dead process)', () => {
    // First write with alive process
    // プロセスが生きている状態での最初の書き込み。
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    process.kill = vi.fn(() => true) as any;
    writeServiceInfo(['telegram']);

    // Now simulate dead process
    // 次にプロセスが終了した状態を再現する。

    process.kill = vi.fn(() => {
      throw new Error('ESRCH');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    }) as any;

    const info = readServiceInfo();
    expect(info).toBeNull();
  });
});

describe('removeServiceInfo', () => {
  // 【補足】期待する識別を指定しなければ、既存の PID ファイルを削除することを検証する。
  it('removes existing PID file', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    process.kill = vi.fn(() => true) as any;
    writeServiceInfo(['test']);
    removeServiceInfo();

    const info = readServiceInfo();
    expect(info).toBeNull();
  });

  // 【補足】ファイルがなくても例外にならないことを検証する。
  it('is a no-op when no PID file exists', () => {
    expect(() => removeServiceInfo()).not.toThrow();
  });

  // 【補足】期待する識別（startedAt, pid, procStart, owner）が 1 つでも違えば削除しないことを検証する。
  // 自分が止まる間に後継プロセスが書いた記録を誤って消さないため。
  it('removes only the pidfile matching the expected service identity', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    process.kill = vi.fn(() => true) as any;
    writeServiceInfo(['dingtalk']);
    const info = readServiceInfo()!;

    for (const successor of [
      { ...info, startedAt: '2026-01-01T00:00:00.000Z' },
      { ...info, pid: info.pid + 1 },
      { ...info, procStart: 'boot-id:successor-start' },
      { ...info, owner: 'serve' as const },
    ]) {
      removeServiceInfo(successor);
      expect(getPidFilePath() in fsStore).toBe(true);
    }

    removeServiceInfo(info);
    expect(getPidFilePath() in fsStore).toBe(false);
  });

  // 【補足】procStart の有無の扱い: どちらも未指定（旧形式）同士や null 同士は一致とみなして削除するが、
  // ファイル側が null で期待側が未指定の場合は一致とみなさず削除しないことを検証する。
  it('matches a legacy identity and a tokenless one when removing', () => {
    const filePath = getPidFilePath();
    const legacy = {
      owner: 'channel' as const,
      pid: 1234,
      startedAt: '2026-01-01T00:00:00.000Z',
      channels: ['dingtalk'],
    };

    fsStore[filePath] = JSON.stringify(legacy);
    removeServiceInfo(legacy);
    expect(filePath in fsStore).toBe(false);

    fsStore[filePath] = JSON.stringify({ ...legacy, procStart: null });
    removeServiceInfo({ ...legacy, procStart: null });
    expect(filePath in fsStore).toBe(false);

    fsStore[filePath] = JSON.stringify({ ...legacy, procStart: null });
    removeServiceInfo(legacy);
    expect(filePath in fsStore).toBe(true);
  });

  // 【補足】ロックが取れないときは削除を見送り、例外にしない（removeServeServiceInfo は false を返す）ことを検証する。
  // 終了処理の途中で例外を出して後片付けが止まるのを避けるため。
  it('skips the removal without throwing when the lock cannot be taken', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    process.kill = vi.fn(() => true) as any;
    writeServeServiceInfo({ channels: ['dingtalk'], servePid: 4321 });
    const info = readServiceInfo()!;

    pidfileLock.failures = 1;
    pidfileLock.failureCode = 'EACCES';

    expect(() => removeServiceInfo(info)).not.toThrow();
    expect(getPidFilePath() in fsStore).toBe(true);

    pidfileLock.failures = 1;
    expect(removeServeServiceInfo(4321)).toBe(false);
    expect(getPidFilePath() in fsStore).toBe(true);
  });
});

describe('removeServeServiceInfo', () => {
  // 【補足】servePid が一致する serve 所有の記録だけを削除し、成否を真偽値で返すことを検証する。
  it('removes only a serve-owned pidfile for the matching serve pid', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    process.kill = vi.fn(() => true) as any;
    writeServeServiceInfo({
      channels: ['telegram'],
      servePid: 4321,
      workerPid: 8765,
    });

    expect(removeServeServiceInfo(9999)).toBe(false);
    expect(readServiceInfo()).toMatchObject({
      owner: 'serve',
      servePid: 4321,
    });

    expect(removeServeServiceInfo(4321)).toBe(true);
    expect(readServiceInfo()).toBeNull();
  });

  // 【補足】単独チャネルサービスの記録は、pid が同じでも serve 用の削除関数では消さないことを検証する。
  it('does not remove standalone channel-owned pidfiles', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    process.kill = vi.fn(() => true) as any;
    writeServiceInfo(['telegram']);

    expect(removeServeServiceInfo(process.pid)).toBe(false);
    expect(readServiceInfo()).toMatchObject({
      owner: 'channel',
      pid: process.pid,
    });
  });

  // 【補足】別マシンの serve 予約は、servePid が一致しても削除しないことを検証する。
  it('does not remove a foreign serve reservation with a colliding pid', () => {
    const reserved = seedForeignServeReservation();

    expect(removeServeServiceInfo(4321)).toBe(false);
    expect(fsStore[getPidFilePath()]).toBe(reserved);
  });

  // 【補足】ファイル削除（unlink）が失敗したら false を返し、記録は残ることを検証する。
  it('returns false when the owned pidfile cannot be unlinked', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    process.kill = vi.fn(() => true) as any;
    writeServeServiceInfo({ channels: ['telegram'], servePid: 4321 });
    fsControls.failUnlink = true;

    expect(removeServeServiceInfo(4321)).toBe(false);
    expect(readServiceInfo()).toMatchObject({
      owner: 'serve',
      servePid: 4321,
    });
  });
});

describe('signalService', () => {
  // 【補足】シグナルを送れたら 'sent' を返すことを検証する。
  it('returns sent when the signal is delivered', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    process.kill = vi.fn(() => true) as any;
    expect(signalService(1234, 'SIGTERM')).toBe('sent');
    expect(process.kill).toHaveBeenCalledWith(1234, 'SIGTERM');
  });

  // 【補足】プロセスが存在しなければ 'refused' を返すことを検証する。
  it('returns refused when the process is not found', () => {
    process.kill = vi.fn(() => {
      throw new Error('ESRCH');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    }) as any;
    expect(signalService(9999)).toBe('refused');
  });

  // 【補足】権限がなく（EPERM）送れない場合は 'not-permitted' を返し、呼び出し側が別の案内を出せるようにすることを検証する。
  it('returns not-permitted when the signal is refused with EPERM', () => {
    process.kill = vi.fn(() => {
      const err = new Error('EPERM') as NodeJS.ErrnoException;
      err.code = 'EPERM';
      throw err;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    }) as any;

    expect(signalService(1234, 'SIGTERM')).toBe('not-permitted');
    expect(process.kill).toHaveBeenCalledWith(1234, 'SIGTERM');
  });

  // 【補足】シグナル未指定なら SIGTERM（穏やかな終了要求）を送ることを検証する。
  it('defaults to SIGTERM', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    process.kill = vi.fn(() => true) as any;
    signalService(1234);
    expect(process.kill).toHaveBeenCalledWith(1234, 'SIGTERM');
  });

  // 【補足】pid 0 には送らない（プロセスグループ全体に届いてしまうため）ことを検証する。
  it('refuses pid 0 without sending a signal', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    process.kill = vi.fn(() => true) as any;
    expect(signalService(0)).toBe('refused');
    expect(process.kill).not.toHaveBeenCalled();
  });

  // 【補足】記録のトークンと現在のトークンが違う（PID が再利用された）場合は送らないことを検証する。
  // 無関係なプロセスを SIGKILL してしまう事故を防ぐ。
  it('does not signal a recycled PID when the process token changed', () => {
    processIdentity.currentToken = 'boot-id:new-start';
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    process.kill = vi.fn(() => true) as any;

    expect(signalService(1234, 'SIGKILL', 'boot-id:old-start')).toBe('refused');
    expect(process.kill).not.toHaveBeenCalled();
  });

  // 【補足】記録にトークンがあるのに現在のトークンが読めない場合も、同一性を確認できないので送らないことを検証する。
  it('does not signal when the current process token is unreadable', () => {
    processIdentity.currentToken = null;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    process.kill = vi.fn(() => true) as any;

    expect(signalService(1234, 'SIGKILL', 'boot-id:old-start')).toBe('refused');
    expect(process.kill).not.toHaveBeenCalled();
  });

  // 【補足】トークンが一致すれば送ることを検証する。
  it('delivers the signal when the process token matches', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    process.kill = vi.fn(() => true) as any;

    expect(signalService(1234, 'SIGTERM', 'boot-id:current-start')).toBe(
      'sent',
    );
    expect(process.kill).toHaveBeenCalledWith(1234, 'SIGTERM');
  });

  // 【補足】トークンの一時的な読み取り失敗は再試行し、一致すれば送ることを検証する。
  it('retries a transient token read before refusing to signal', () => {
    processIdentity.tokenReads.push(null, 'boot-id:recorded-start');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    process.kill = vi.fn(() => true) as any;

    expect(signalService(1234, 'SIGTERM', 'boot-id:recorded-start')).toBe(
      'sent',
    );
    expect(process.kill).toHaveBeenCalledWith(1234, 'SIGTERM');
  });
});

describe('waitForExit', () => {
  // 【補足】既にプロセスが終了していれば、すぐに true を返すことを検証する。
  it('returns true immediately if process is already dead', async () => {
    process.kill = vi.fn(() => {
      throw new Error('ESRCH');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    }) as any;

    const result = await waitForExit(9999, 1000, 50);
    expect(result).toBe(true);
  });

  // 【補足】pid 0 は確認せずに終了済み（true）とみなすことを検証する。
  it('treats pid 0 as already exited without polling it', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    process.kill = vi.fn(() => true) as any;

    const result = await waitForExit(0, 1000, 50);

    expect(result).toBe(true);
    expect(process.kill).not.toHaveBeenCalled();
  });

  // 【補足】50ms 間隔でポーリングし、制限時間（2 秒）内にプロセスが終了すれば true を返すことを検証する。
  it('returns true when process dies within timeout', async () => {
    let alive = true;

    process.kill = vi.fn(() => {
      if (!alive) throw new Error('ESRCH');
      return true;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    }) as any;

    // Kill after 100ms
    // 100ミリ秒後に終了させる。
    setTimeout(() => {
      alive = false;
    }, 100);

    const result = await waitForExit(1234, 2000, 50);
    expect(result).toBe(true);
  });

  // 【補足】制限時間（150ms）を過ぎても生きていれば false を返すことを検証する。
  it('returns false on timeout when process stays alive', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    process.kill = vi.fn(() => true) as any;

    const result = await waitForExit(1234, 150, 50);
    expect(result).toBe(false);
  });

  // 【補足】PID は生きていてもトークンが違えば元のプロセスは終了したとみなし、1 回の確認で true を返すことを検証する。
  it('treats a recycled PID as the original process having exited', async () => {
    processIdentity.currentToken = 'boot-id:new-start';
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    process.kill = vi.fn(() => true) as any;

    const result = await waitForExit(1234, 1000, 50, 'boot-id:old-start');

    expect(result).toBe(true);
    expect(process.kill).toHaveBeenCalledTimes(1);
    expect(process.kill).toHaveBeenCalledWith(1234, 0);
  });
});
