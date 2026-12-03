/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// 【補足】このファイルの役割: hostEnvironment.ts の実行環境検出関数のテスト。
//   - detectContainer(): Linux 上で Docker/Podman/containerd/Kubernetes などのコンテナ内かを判定
//   - detectRosetta(): macOS で x64 版 Node が Apple Silicon 上の Rosetta 2（x86 エミュレーション）
//     で動いているかを判定
// どちらも診断情報・テレメトリ用で、パッケージの公開 API（index.ts）からエクスポートされる。
// 失敗しても例外を外へ漏らさず false を返すことが重要な要件。
// fs / os / child_process をすべてモックし、実機の環境に依存せずに分岐を検証する。

// 【補足】モジュールのモック（vi.mock）から呼ぶ差し替え用の関数。テストごとに戻り値を変える。
const existsSync = vi.fn<(path: string) => boolean>();
const readFileSync = vi.fn<(path: string, encoding: string) => string>();
const cpus = vi.fn<() => Array<{ model: string }>>();
const execFileSync = vi.fn<(file: string, args: string[]) => string>();

vi.mock('node:fs', () => ({
  existsSync: (path: string) => existsSync(path),
  readFileSync: (path: string, encoding: string) =>
    readFileSync(path, encoding),
}));

vi.mock('node:os', () => ({
  cpus: () => cpus(),
}));

vi.mock('node:child_process', () => ({
  execFileSync: (file: string, args: string[]) => execFileSync(file, args),
}));

// 【補足】モック定義の後に動的 import（トップレベル await）で読み込み、モック済みの
// fs/os/child_process を使わせる。
const { detectContainer, detectRosetta } = await import('./hostEnvironment.js');

describe('detectContainer', () => {
  const originalDockerContainer = process.env['DOCKER_CONTAINER'];
  const originalPlatform = process.platform;

  // 【補足】毎回「Linux・マーカーファイル無し・DOCKER_CONTAINER 未設定」の素のホストから始める。
  // process.platform は読み取り専用なので Object.defineProperty で上書きする。
  beforeEach(() => {
    existsSync.mockReset();
    readFileSync.mockReset();
    existsSync.mockReturnValue(false);
    readFileSync.mockReturnValue('');
    delete process.env['DOCKER_CONTAINER'];
    Object.defineProperty(process, 'platform', {
      value: 'linux',
      configurable: true,
    });
  });

  afterEach(() => {
    if (originalDockerContainer === undefined) {
      delete process.env['DOCKER_CONTAINER'];
    } else {
      process.env['DOCKER_CONTAINER'] = originalDockerContainer;
    }
    Object.defineProperty(process, 'platform', {
      value: originalPlatform,
      configurable: true,
    });
  });

  // 【補足】Linux 以外（macOS）ではファイルの存在確認すら行わず false を返すこと。
  it('skips probing off Linux', () => {
    Object.defineProperty(process, 'platform', {
      value: 'darwin',
      configurable: true,
    });
    existsSync.mockReturnValue(true);

    expect(detectContainer()).toBe(false);
    expect(existsSync).not.toHaveBeenCalled();
  });

  // 【補足】以下 4 件は検出手段ごとの確認: Docker の /.dockerenv、Podman の /run/.containerenv、
  // PID 1 の cgroup（/proc/1/cgroup）に containerd や kubepods の文字列が含まれるか。
  it('detects Docker via the /.dockerenv marker', () => {
    existsSync.mockImplementation((path) => path === '/.dockerenv');

    expect(detectContainer()).toBe(true);
  });

  it('detects podman via the /run/.containerenv marker', () => {
    existsSync.mockImplementation((path) => path === '/run/.containerenv');

    expect(detectContainer()).toBe(true);
  });

  it('detects containerd from the PID 1 cgroup', () => {
    existsSync.mockImplementation((path) => path === '/proc/1/cgroup');
    readFileSync.mockReturnValue('0::/system.slice/containerd.service');

    expect(detectContainer()).toBe(true);
  });

  it('detects Kubernetes from the PID 1 cgroup', () => {
    existsSync.mockImplementation((path) => path === '/proc/1/cgroup');
    readFileSync.mockReturnValue('0::/kubepods/besteffort/pod123');

    expect(detectContainer()).toBe(true);
  });

  // 【補足】ファイルで判定できない場合は環境変数 DOCKER_CONTAINER にフォールバックする。
  it('falls back to the DOCKER_CONTAINER env var', () => {
    process.env['DOCKER_CONTAINER'] = '1';

    expect(detectContainer()).toBe(true);
  });

  it('returns false on a plain host', () => {
    expect(detectContainer()).toBe(false);
  });

  // 【補足】cgroup が読めてもコンテナ実行環境の名前がなければ（通常の systemd の init.scope）false。
  it('returns false when the cgroup names no container runtime', () => {
    existsSync.mockImplementation((path) => path === '/proc/1/cgroup');
    readFileSync.mockReturnValue('0::/init.scope');

    expect(detectContainer()).toBe(false);
  });

  // 【補足】以下 2 件はエラー耐性: 読み取り権限エラーや存在確認自体の例外が起きても、
  // 例外を投げずに false（コンテナではない）とする。診断用の関数が CLI を落とさないため。
  it('treats an unreadable cgroup as not a container', () => {
    existsSync.mockImplementation((path) => path === '/proc/1/cgroup');
    readFileSync.mockImplementation(() => {
      throw new Error('EACCES');
    });

    expect(detectContainer()).toBe(false);
  });

  it('never lets a filesystem failure escape', () => {
    existsSync.mockImplementation(() => {
      throw new Error('EPERM');
    });

    expect(() => detectContainer()).not.toThrow();
    expect(detectContainer()).toBe(false);
  });
});

describe('detectRosetta', () => {
  const originalPlatform = process.platform;
  const originalArch = process.arch;

  // 【補足】process.platform（OS）と process.arch（Node のビルドの CPU アーキテクチャ）を偽装する。
  // Rosetta 下では arch が 'x64' なのに CPU は Apple 製、という食い違いが検出の手がかりになる。
  function fakeHost(platform: string, arch: string) {
    Object.defineProperty(process, 'platform', {
      value: platform,
      configurable: true,
    });
    Object.defineProperty(process, 'arch', { value: arch, configurable: true });
  }

  beforeEach(() => {
    cpus.mockReset();
    execFileSync.mockReset();
    cpus.mockReturnValue([{ model: 'Apple M4 Pro' }]);
    execFileSync.mockReturnValue('0');
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', {
      value: originalPlatform,
      configurable: true,
    });
    Object.defineProperty(process, 'arch', {
      value: originalArch,
      configurable: true,
    });
  });

  // 【補足】x64 プロセスなのに CPU 名が Apple チップ → Rosetta による変換（translation）中と判定。
  // CPU 名だけで決まるので sysctl コマンドは実行しない。
  it('detects translation when an x64 process reports an Apple chip', () => {
    fakeHost('darwin', 'x64');
    cpus.mockReturnValue([{ model: 'Apple M4 Pro' }]);

    expect(detectRosetta()).toBe(true);
    expect(execFileSync).not.toHaveBeenCalled();
  });

  // 【補足】CPU 名が Intel なら本物の Intel Mac なので false（こちらも sysctl 不要）。
  it('reports false on a genuine Intel Mac', () => {
    fakeHost('darwin', 'x64');
    cpus.mockReturnValue([
      { model: 'Intel(R) Core(TM) i7-9750H CPU @ 2.60GHz' },
    ]);

    expect(detectRosetta()).toBe(false);
    expect(execFileSync).not.toHaveBeenCalled();
  });

  // 【補足】ネイティブ arm64 や macOS 以外では Rosetta はあり得ないので、cpus() すら呼ばない。
  it('skips detection entirely on native arm64', () => {
    fakeHost('darwin', 'arm64');

    expect(detectRosetta()).toBe(false);
    expect(cpus).not.toHaveBeenCalled();
    expect(execFileSync).not.toHaveBeenCalled();
  });

  it('skips detection entirely off macOS', () => {
    fakeHost('linux', 'x64');

    expect(detectRosetta()).toBe(false);
    expect(cpus).not.toHaveBeenCalled();
    expect(execFileSync).not.toHaveBeenCalled();
  });

  // 【補足】CPU 名から判断できない場合（仮想 CPU など）は `sysctl -n sysctl.proc_translated`
  // を実行し、'1' なら Rosetta 下、'0' なら非変換と判定する。以下 3 件でその結果・失敗時を検証。
  it('falls back to sysctl when the CPU model names no known vendor', () => {
    fakeHost('darwin', 'x64');
    cpus.mockReturnValue([{ model: 'Virtual CPU @ 3.00GHz' }]);
    execFileSync.mockReturnValue('1\n');

    expect(detectRosetta()).toBe(true);
    expect(execFileSync).toHaveBeenCalledWith('sysctl', [
      '-n',
      'sysctl.proc_translated',
    ]);
  });

  it('honours a negative sysctl fallback', () => {
    fakeHost('darwin', 'x64');
    cpus.mockReturnValue([{ model: 'Virtual CPU @ 3.00GHz' }]);
    execFileSync.mockReturnValue('0\n');

    expect(detectRosetta()).toBe(false);
  });

  it('reports false when the sysctl fallback is unavailable', () => {
    fakeHost('darwin', 'x64');
    cpus.mockReturnValue([{ model: 'Virtual CPU @ 3.00GHz' }]);
    execFileSync.mockImplementation(() => {
      throw new Error('ENOENT');
    });

    expect(detectRosetta()).toBe(false);
  });

  // 【補足】os.cpus() が例外を投げても外へ漏らさず false を返すこと。
  it('never lets a cpus() failure escape', () => {
    fakeHost('darwin', 'x64');
    cpus.mockImplementation(() => {
      throw new Error('EINVAL');
    });

    expect(() => detectRosetta()).not.toThrow();
    expect(detectRosetta()).toBe(false);
  });
});
