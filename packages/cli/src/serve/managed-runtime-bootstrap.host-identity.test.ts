/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-runtime-bootstrap.ts の inspectSshStorage()
// （SSH 接続先ノードのストレージとホストの身元（hostId）を調べる関数）のうち、
// 「ホスト識別子（host identity）の読み取り」部分に絞ったテスト。
// hostId は Linux では /etc/machine-id、macOS では ioreg コマンドの IOPlatformUUID から HMAC で導出される。
// ここでは次を検証する:
// - machine-id が無い/読めない/空、ioreg が失敗/UUID なしのときは、生の OS エラー（ENOENT 等）を
//   漏らさず `ssh_runtime_identity_conflict`（安定したホスト識別子が得られない）として拒否する
// - 正常に読めれば 64 桁 16 進の hostId が得られる（対照実験）
// - 未対応 OS は別のエラーコードのまま
// OS 依存部分は process.platform の書き換えと、node:fs / node:child_process の部分モックで再現する。

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The host identity is read once per process and cached in a module-level
// binding, so every case needs its own module instance: without the reset, the
// first case that derives an identity would answer for all the rest and the
// refusal cases below would never reach the read at all.
//
// 日本語
// ホスト識別子はプロセスごとに 1 回だけ読まれ、モジュールレベルの変数にキャッシュされる。そのため
// テストケースごとに別のモジュールインスタンスが必要になる: リセットしないと、最初に識別子を導出した
// ケースの結果が以降すべてのケースに使い回され、下の拒否系ケースは読み取り処理まで到達しなくなる。
// 【補足】vi.resetModules() でモジュールキャッシュを捨ててから動的 import() し直すことで、
// 毎回まっさらな managed-runtime-bootstrap.js を得る（直前に vi.doMock したモックも反映される）。
const loadBootstrap = async () => {
  vi.resetModules();
  return import('./managed-runtime-bootstrap.js');
};

// 【補足】process.platform は通常読み取り専用なので、Object.defineProperty で上書きして
// Linux/macOS/Windows のどの環境で動いているかを偽装する（afterEach で元に戻す）。
const setPlatform = (platform: NodeJS.Platform) => {
  Object.defineProperty(process, 'platform', {
    value: platform,
    configurable: true,
  });
};

describe('SSH storage host identity', () => {
  const realPlatform = process.platform;
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'qwen-host-identity-'));
    // The storage root must be canonical, and macOS's temporary directory may
    // itself be a symlink.
    // ストレージのルートは正準パスでなければならず、macOS の一時ディレクトリ自体が
    // シンボリックリンクである場合があるため（/var → /private/var）、realpath で実体パスに解決しておく。
    root = await (await import('node:fs/promises')).realpath(root);
  });

  // 【補足】各テスト後に platform を元に戻し、doMock したモジュールのモックを解除し、
  // 一時ディレクトリを削除する（他テストへの影響を残さないため）。
  afterEach(async () => {
    setPlatform(realPlatform);
    vi.doUnmock('node:fs');
    vi.doUnmock('node:child_process');
    vi.resetModules();
    await rm(root, { recursive: true, force: true });
  });

  // Read through the real filesystem except for the one host file, so the
  // canonical-root, directory and access checks in front of the read still run
  // against a real directory rather than a stub that would answer all of them.
  //
  // 日本語
  // 読み取りはこのホストファイル 1 つ（/etc/machine-id）を除いて本物のファイルシステムを通す。
  // こうすると、読み取りの前段にある正準ルート・ディレクトリ・アクセス権のチェックは、
  // 何でも OK と答えるスタブではなく実在のディレクトリに対して実行される。
  // 【補足】vi.doMock は（vi.mock と違い巻き上げされず）呼んだ後の import にだけ効く。
  // vi.importActual で本物の node:fs を取り、promises.readFile だけ差し替えた部分モックを返している。
  const mockMachineId = (
    result: { text: string } | { error: NodeJS.ErrnoException },
  ) => {
    vi.doMock('node:fs', async () => {
      const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
      return {
        ...actual,
        promises: {
          ...actual.promises,
          readFile: ((file: unknown, ...rest: unknown[]) =>
            file === '/etc/machine-id'
              ? 'error' in result
                ? Promise.reject(result.error)
                : Promise.resolve(result.text)
              : (actual.promises.readFile as (...a: unknown[]) => unknown)(
                  file,
                  ...rest,
                )) as typeof actual.promises.readFile,
        },
      };
    });
  };

  // 【補足】macOS 用: /usr/sbin/ioreg の実行（execFileSync）だけを差し替え、指定テキストを返すか例外を投げる。
  // それ以外のコマンドは本物の execFileSync に委譲する。
  const mockIoreg = (result: { text: string } | { error: Error }) => {
    vi.doMock('node:child_process', async () => {
      const actual =
        await vi.importActual<typeof import('node:child_process')>(
          'node:child_process',
        );
      return {
        ...actual,
        execFileSync: ((file: unknown, ...rest: unknown[]) => {
          if (file !== '/usr/sbin/ioreg')
            return (actual.execFileSync as (...a: unknown[]) => unknown)(
              file,
              ...rest,
            );
          if ('error' in result) throw result.error;
          return result.text;
        }) as typeof actual.execFileSync,
      };
    });
  };

  // 【補足】Node のファイル操作が「ファイルが無い」ときに投げるエラー（code: 'ENOENT'）を模したもの。
  const enoent = () =>
    Object.assign(
      new Error("ENOENT: no such file or directory, open '/etc/machine-id'"),
      {
        code: 'ENOENT',
      },
    );

  // The defect this file exists for: a minimal container image ships no
  // /etc/machine-id, because systemd writes it at first boot and a container
  // never boots systemd. The read used to throw a raw ENOENT past the module's
  // own refusal, so the protocol boundary reported `ssh_runtime_state_unavailable`
  // — "state is unavailable" for a host that simply cannot prove a stable
  // identity. Eight jobs across four unrelated PRs failed this way (#16975).
  //
  // 日本語
  // このファイルが存在する理由となった不具合: 最小構成のコンテナイメージには /etc/machine-id が無い。
  // systemd が初回起動時に書き込むファイルだが、コンテナでは systemd が起動しないためである。
  // 以前は読み取りが生の ENOENT をモジュール自身の拒否処理の外まで投げてしまい、プロトコル境界では
  // `ssh_runtime_state_unavailable`（状態が取得できない）と報告されていた — 実際には
  // 「安定した識別子を証明できないホスト」にすぎないのに。無関係な 4 つの PR で計 8 ジョブがこれで失敗した（#16975）。
  // 【補足】ここでは ENOENT が、再試行しても無駄な（retryable: false）identity_conflict に変換されることを確認する。
  it('refuses an absent machine-id as an identity conflict, not a raw ENOENT', async () => {
    setPlatform('linux');
    mockMachineId({ error: enoent() });
    const { inspectSshStorage, SshBootstrapError } = await loadBootstrap();

    const failure = await inspectSshStorage(root).catch(
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(SshBootstrapError);
    expect(failure).toMatchObject({
      code: 'ssh_runtime_identity_conflict',
      message: 'Stable host identity is unavailable.',
      retryable: false,
    });
    // The reported cause must be the refusal, not the filesystem's own text:
    // this is what the old code leaked to the caller.
    // 報告される原因はファイルシステム自身の文言ではなく拒否メッセージでなければならない:
    // 古いコードが呼び出し元に漏らしていたのがまさにこれ（ENOENT の文言）だった。
    expect((failure as Error).message).not.toContain('ENOENT');
  });

  // 【補足】権限不足（EACCES）で読めない場合も、ファイルが無い場合と同じく identity_conflict で拒否する。
  it('refuses an unreadable machine-id the same way', async () => {
    setPlatform('linux');
    mockMachineId({
      error: Object.assign(new Error('EACCES: permission denied'), {
        code: 'EACCES',
      }),
    });
    const { inspectSshStorage } = await loadBootstrap();

    await expect(inspectSshStorage(root)).rejects.toMatchObject({
      code: 'ssh_runtime_identity_conflict',
      message: 'Stable host identity is unavailable.',
    });
  });

  // A present but empty file is not an identity. systemd's documented
  // "uninitialized" state is an empty /etc/machine-id, so this is a real host
  // condition rather than a synthetic one, and it must refuse rather than HMAC
  // the empty string into a host id every such host would share.
  //
  // 日本語
  // ファイルが存在しても空なら識別子ではない。systemd が文書化している「未初期化」状態は
  // 空の /etc/machine-id なので、これは作り物ではなく実在するホストの状態である。空文字列を
  // HMAC して host id にしてしまうと、同じ状態のホストすべてが同じ id を共有してしまうため、拒否しなければならない。
  it('refuses an empty machine-id instead of hashing it', async () => {
    setPlatform('linux');
    mockMachineId({ text: '   \n' });
    const { inspectSshStorage } = await loadBootstrap();

    await expect(inspectSshStorage(root)).rejects.toMatchObject({
      code: 'ssh_runtime_identity_conflict',
      message: 'Stable host identity is unavailable.',
    });
  });

  // The negative control. Without it, a change that refused every read would
  // pass all three cases above while breaking every real host.
  // 対照実験（negative control）。これが無いと、どんな読み取りも拒否するような変更が
  // 上の 3 ケースをすべて通過しつつ、実在のすべてのホストを壊してしまう。
  it('derives the host id from a readable machine-id', async () => {
    setPlatform('linux');
    mockMachineId({ text: 'a'.repeat(32) + '\n' });
    const { inspectSshStorage } = await loadBootstrap();

    const identity = await inspectSshStorage(root);
    expect(identity.hostId).toMatch(/^[0-9a-f]{64}$/);
    expect(identity.root).toBe(root);
    // Trailing whitespace is not part of the identity: the same host must
    // derive the same id whether or not the file ends in a newline.
    // 末尾の空白は識別子に含めない: ファイルの最後に改行があってもなくても、同じホストは同じ id を導出しなければならない。
    // 【補足】キャッシュを避けるためモジュールを読み直し、改行なし版で同じ hostId になるかを確かめている。
    vi.resetModules();
    mockMachineId({ text: 'a'.repeat(32) });
    const reloaded = await loadBootstrap();
    expect((await reloaded.inspectSshStorage(root)).hostId).toBe(
      identity.hostId,
    );
  });

  // macOS reads the identity through ioreg, which can be absent, refuse to run
  // or time out. That path had the same hole and no coverage at all.
  // macOS は ioreg 経由で識別子を読むが、ioreg は存在しない・実行を拒否される・タイムアウトする、
  // といったことがあり得る。この経路にも同じ穴があり、しかもテストが一切無かった。
  it('refuses a failing ioreg instead of leaking its error', async () => {
    setPlatform('darwin');
    mockIoreg({
      error: Object.assign(new Error('spawnSync /usr/sbin/ioreg ENOENT'), {
        code: 'ENOENT',
      }),
    });
    const { inspectSshStorage } = await loadBootstrap();

    await expect(inspectSshStorage(root)).rejects.toMatchObject({
      code: 'ssh_runtime_identity_conflict',
      message: 'Stable host identity is unavailable.',
    });
  });

  // 【補足】ioreg 自体は成功しても、出力に IOPlatformUUID 行が無ければ識別子なしとして拒否する。
  it('refuses ioreg output that carries no platform UUID', async () => {
    setPlatform('darwin');
    mockIoreg({ text: '+-o root  <class IOPlatformExpertDevice>\n' });
    const { inspectSshStorage } = await loadBootstrap();

    await expect(inspectSshStorage(root)).rejects.toMatchObject({
      code: 'ssh_runtime_identity_conflict',
      message: 'Stable host identity is unavailable.',
    });
  });

  // 【補足】macOS の正常系（対照実験）: IOPlatformUUID から 64 桁 16 進（SHA-256 の HMAC）の hostId が得られる。
  it('derives the host id from the platform UUID on macOS', async () => {
    setPlatform('darwin');
    mockIoreg({
      text: '    "IOPlatformUUID" = "12345678-90AB-CDEF-1234-567890ABCDEF"\n',
    });
    const { inspectSshStorage } = await loadBootstrap();

    expect((await inspectSshStorage(root)).hostId).toMatch(/^[0-9a-f]{64}$/);
  });

  // The refusal must not weaken the platform gate in front of it: an
  // unsupported platform is a different, non-retryable error, and swallowing
  // every read error must not turn it into an identity conflict.
  //
  // 日本語
  // この拒否処理が、その手前にあるプラットフォームの判定を弱めてはならない: 未対応のプラットフォームは
  // 別の、再試行不可のエラーであり、読み取りエラーを一律に握りつぶす処理がそれを
  // identity conflict に変えてしまってはいけない。
  it('still refuses an unsupported platform with its own code', async () => {
    setPlatform('win32');
    const { inspectSshStorage } = await loadBootstrap();

    await expect(inspectSshStorage(root)).rejects.toMatchObject({
      code: 'ssh_runtime_platform_unsupported',
    });
  });
});
