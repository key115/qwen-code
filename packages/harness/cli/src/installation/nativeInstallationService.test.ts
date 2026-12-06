/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { createHash } from 'node:crypto';
import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createNativeInstallation,
  type NativeEvent,
  type NativeReleaseSelection,
  type ReleasePolicy,
} from './nativeInstallationService.js';
import { downloadFile } from './update/manifest.js';

// 【補足】このファイルの役割: nativeInstallationService.ts の createNativeInstallation() が返す
// install / update / rollback / cleanup の振る舞いを、実ファイルシステム（一時ディレクトリ）上で
// 検証する結合寄りの単体テスト。ネットワークだけはモックし、それ以外（SHA256 検証・リンク作成・
// version.txt・previous-update.json・インストール元マーカー）は本物の処理を通す。
// 実運用では qwen/operations.ts が Qwen 用の ReleasePolicy を渡してこのサービスを使う。
// 主な観点:
// - 検証に失敗した成果物を絶対に有効化しない（起動用エントリーを壊さない）
// - ローカルにある版へのロールバックはネットワーク（getArtifact / downloadFile）を使わない
// - 「1 つ前の版へ戻す」ための履歴（previous-update.json）が正しく記録・破棄される

// 【補足】manifest.js のうち downloadFile だけをモックに置き換え、verifySHA256 などは本物を使う。
// `original` は元モジュールを読み込む関数で、スプレッド構文 `...` で全エクスポートをコピーした上で
// 一部だけ上書きしている（部分モック）。
vi.mock('./update/manifest.js', async (original) => ({
  ...(await original<typeof import('./update/manifest.js')>()),
  downloadFile: vi.fn(),
}));

// 【補足】payload は「ダウンロードされる新しい実行ファイル」の中身の代わり。
// suffix は Windows では実行ファイル名に .exe が付くことへの対応。
let directory: string;
const payload = 'new binary fixture';
const suffix = process.platform === 'win32' ? '.exe' : '';
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'native-installation-'));
  vi.mocked(downloadFile).mockImplementation(async (_url, destination) => {
    await writeFile(destination, payload);
  });
});
// 【補足】ダウンロード先の一時ファイルと展開用ディレクトリ（<名前>-extract）は OS の tmpdir に
// 作られるため、テスト用ディレクトリとは別に、downloadFile の呼び出し履歴から辿って掃除する。
afterEach(async () => {
  for (const [, path] of vi.mocked(downloadFile).mock.calls) {
    await rm(path, { force: true });
    await rm(path.replace(/\.bin$/, '') + '-extract', {
      recursive: true,
      force: true,
    });
  }
  vi.clearAllMocks();
  await rm(directory, { recursive: true, force: true });
});

// 【補足】テスト用のサービス一式を組み立てるヘルパー。
// - overrides: 選択されるリリース（既定は version 1.2.3、reuseLocal=true）の一部を上書きする。
//   Partial<T> は「T の全プロパティを省略可能にした型」。
// - allows: ポリシーがそのバージョンを許可するか（false で「製品の版系列外」を再現）。
// - policy.resolve: previous（直前の更新記録）が渡されたら、その fromVersion を選ぶ。
//   実際の qwen/releasePolicy.ts の rollback 時の挙動を簡略化して模している。
// - events: サービスが出す進捗イベントを配列に記録し、段階の成否を検証できるようにする。
// - paths: binDir（版ごとの実行ファイル置き場）と linkPath（PATH 上の起動用エントリー）。
function fixture(
  overrides: Partial<NativeReleaseSelection> = {},
  allows = true,
) {
  const events: NativeEvent[] = [];
  const getArtifact = vi.fn(async () => ({
    os: 'darwin',
    arch: 'arm64',
    url: 'https://example.invalid/fixture.bin',
    sha256: createHash('sha256').update(payload).digest('hex'),
  }));
  const selection: NativeReleaseSelection = {
    version: '1.2.3',
    getArtifact,
    reuseLocal: true,
    ...overrides,
  };
  const policy = {
    resolve: vi.fn<ReleasePolicy['resolve']>(
      async (_operation, previous) => ({
        ...selection,
        version: previous?.fromVersion ?? selection.version,
      }),
    ),
    allows: vi.fn(() => allows),
  };
  const paths = {
    binaryName: 'qwen',
    binDir: join(directory, 'versions'),
    linkPath: join(directory, 'entry', `qwen${suffix}`),
  };
  return {
    paths,
    policy,
    events,
    getArtifact,
    service: createNativeInstallation({
      paths,
      policy,
      keepVersions: 3,
      events: (event) => events.push(event),
    }),
  };
}

// 【補足】基本的な実行フロー（ダウンロード・検証・有効化、ポリシーと guard による拒否）の検証。
describe('native installation execution', () => {
  // 【補足】update で成果物をダウンロードし、SHA256 検証に成功して起動用エントリーが新しい内容に
  // なり、version.txt に版が記録されること。製品固有の実行環境なしで動く（サービスが汎用である）ことも示す。
  it('downloads, verifies and activates without any product runtime', async () => {
    const f = fixture();
    expect(await f.service.update()).toMatchObject({
      version: '1.2.3',
      reused: false,
    });
    expect(await readFile(f.paths.linkPath, 'utf8')).toBe(payload);
    expect(await readFile(join(f.paths.binDir, 'version.txt'), 'utf8')).toBe(
      '1.2.3\n',
    );
    expect(f.events.map((e) => `${e.stage}:${e.phase}`)).toContain(
      'checksum:success',
    );
    expect(f.policy.resolve).toHaveBeenCalledOnce();
  });

  // 【補足】ロールバック先がローカルにあれば、getArtifact（マニフェスト取得）も downloadFile も
  // 呼ばずにオフラインで切り替えること。rollback は version.txt（更新用のポインター）を書かない。
  it('reuses a local rollback offline without querying an artifact or writing a new version pointer', async () => {
    const f = fixture();
    await mkdir(f.paths.binDir, { recursive: true });
    await writeFile(join(f.paths.binDir, `qwen-1.2.3${suffix}`), payload);
    expect(await f.service.rollback()).toMatchObject({ reused: true });
    expect(await readFile(f.paths.linkPath, 'utf8')).toBe(payload);
    expect(f.getArtifact).not.toHaveBeenCalled();
    expect(downloadFile).not.toHaveBeenCalled();
    await expect(
      readFile(join(f.paths.binDir, 'version.txt')),
    ).rejects.toThrow();
  });

  // 【補足】ポリシーが許可しない版（例: 別の製品系列の古い版）は、ローカルに存在していても
  // 再利用・ダウンロードの前に拒否すること。
  it('rejects an out-of-line target before local reuse or download', async () => {
    const f = fixture({ version: '0.2.6' }, false);
    await mkdir(f.paths.binDir, { recursive: true });
    await writeFile(join(f.paths.binDir, `qwen-0.2.6${suffix}`), 'old line');
    await expect(f.service.rollback()).rejects.toThrow(
      'outside the product version line',
    );
    expect(f.getArtifact).not.toHaveBeenCalled();
    expect(downloadFile).not.toHaveBeenCalled();
  });

  // 【補足】ダウンロード内容が壊れていて SHA256 が一致しなければ例外にし、起動用エントリーを
  // 作らないこと。checksum 段階の failure イベントが出ることも確認する。
  it('does not activate a bad checksum', async () => {
    const f = fixture();
    vi.mocked(downloadFile).mockImplementationOnce(async (_url, path) => {
      await writeFile(path, 'corrupt');
    });
    await expect(f.service.update()).rejects.toThrow('SHA256 mismatch');
    await expect(readFile(f.paths.linkPath)).rejects.toThrow();
    expect(
      f.events.some((e) => e.stage === 'checksum' && e.phase === 'failure'),
    ).toBe(true);
  });

  // 【補足】guard / record フックの順序と効果の検証。
  // 1. 配置の前に guard.renewBeforeInstall() が await されること。
  // 2. 切り替え直前に record.beforeActivate() が呼ばれること。
  // 3. beforeActivate の中で権限が取り消された（authorized=false）場合、直後の assertAuthorized() で
  //    'withdrawn' になり、起動用エントリーは作られないこと。版ごとの実行ファイル自体は配置済みで残る。
  it('awaits renewal and necessary recording, and blocks activation after withdrawal', async () => {
    let authorized = true;
    const guard = {
      assertIdentity: vi.fn(),
      assertAuthorized: vi.fn(() => {
        if (!authorized) throw new Error('withdrawn');
      }),
      renewBeforeInstall: vi.fn(async () => {}),
    };
    const record = {
      beforeActivate: vi.fn(async () => {
        authorized = false;
      }),
    };
    const f = fixture({ reuseLocal: false, guard, record });
    await expect(f.service.update()).rejects.toThrow('withdrawn');
    expect(guard.renewBeforeInstall).toHaveBeenCalledOnce();
    expect(record.beforeActivate).toHaveBeenCalledOnce();
    await expect(readFile(f.paths.linkPath)).rejects.toThrow();
    expect(
      await readFile(join(f.paths.binDir, `qwen-1.2.3${suffix}`), 'utf8'),
    ).toBe(payload);
  });
});

// 【補足】install / rollback の取り決め（履歴の扱い、bootstrap の再利用、失敗時の後始末）の検証。
// it.skipIf(条件) はシンボリックリンクを使うテストを Windows では実行しないための指定。
describe('installation and rollback contracts', () => {
  // 【補足】1.0.0 が有効な状態で 1.2.3 に更新した後、同じ 1.2.3 への更新を再実行しても
  // （ローカル再利用でも再ダウンロードでも）「1.0.0 → 1.2.3」の履歴が消えず、
  // rollback({ previous: true }) でオフラインに 1.0.0 へ戻れることを確認する。
  // キャッシュだけの 1.0.1〜1.0.3 があっても、直前の版 1.0.0 が古い版の削除対象にならないことも含む。
  it.skipIf(process.platform === 'win32').each([true, false])(
    'preserves the previous version on a same-version update (reuseLocal=%s)',
    async (reuseLocal) => {
      const f = fixture();
      await mkdir(f.paths.binDir, { recursive: true });
      await mkdir(join(directory, 'entry'));
      const previous = join(f.paths.binDir, 'qwen-1.0.0');
      await writeFile(previous, 'previous active');
      for (const version of ['1.0.1', '1.0.2', '1.0.3'])
        await writeFile(join(f.paths.binDir, `qwen-${version}`), 'cached only');
      await symlink(previous, f.paths.linkPath);
      await f.service.update();

      const retry = fixture({ reuseLocal });
      await retry.service.update();
      f.getArtifact.mockClear();
      await expect(
        f.service.rollback({ previous: true }),
      ).resolves.toMatchObject({ version: '1.0.0', reused: true });
      expect(await readFile(f.paths.linkPath, 'utf8')).toBe('previous active');
      expect(f.getArtifact).not.toHaveBeenCalled();
    },
  );

  it.skipIf(process.platform === 'win32').each(['symlink', 'copy'])(
    'rolls back offline to the prior active %s, preserving it during cleanup',
    async (entry) => {
      // 【補足】起動用エントリーがシンボリックリンクの場合とコピー（実体ファイル）の場合の両方で:
      // 1. 履歴がない状態の rollback({ previous: true }) は '--to' を案内するエラーになる。
      // 2. update で 1.2.3 に更新すると「1.0.0 → 1.2.3」の履歴が残る（1.0.0 は削除されない）。
      // 3. 次の 1.3.0 への更新が有効化直前に取り消されて失敗しても、履歴は壊れない。
      // 4. rollback({ previous: true }) でダウンロードなしに 1.0.0 へ戻る。
      // 5. 戻した後は履歴が消えるので、もう一度 previous で戻ろうとすると再びエラーになる。
      const f = fixture();
      await mkdir(f.paths.binDir, { recursive: true });
      await mkdir(join(directory, 'entry'));
      const previous = join(f.paths.binDir, 'qwen-1.0.0');
      await writeFile(previous, 'previous active');
      for (const version of ['1.0.1', '1.0.2', '1.0.3'])
        await writeFile(join(f.paths.binDir, `qwen-${version}`), 'cached only');
      if (entry === 'symlink') {
        await symlink(previous, f.paths.linkPath);
      } else {
        await writeFile(f.paths.linkPath, '#!/bin/sh\necho 1.0.0\n', {
          mode: 0o755,
        });
      }

      await expect(f.service.rollback({ previous: true })).rejects.toThrow('--to');
      expect(f.getArtifact).not.toHaveBeenCalled();
      await f.service.update();
      let authorized = true;
      const failed = fixture({
        version: '1.3.0',
        reuseLocal: false,
        guard: {
          assertIdentity: () => {},
          assertAuthorized: () => {
            if (!authorized) throw new Error('withdrawn');
          },
          renewBeforeInstall: async () => {},
        },
        record: {
          beforeActivate: async () => {
            authorized = false;
          },
        },
      });
      await expect(failed.service.update()).rejects.toThrow('withdrawn');
      f.getArtifact.mockClear();
      await expect(f.service.rollback({ previous: true })).resolves.toMatchObject({
        version: '1.0.0',
        reused: true,
      });
      expect(await readFile(f.paths.linkPath, 'utf8')).toBe('previous active');
      expect(f.getArtifact).not.toHaveBeenCalled();
      await expect(f.service.rollback({ previous: true })).rejects.toThrow('--to');
    },
  );

  it.skipIf(process.platform === 'win32').each(['entry changed', 'target missing'])(
    'does not use a rollback record when the %s',
    async (scenario) => {
      // 【補足】履歴が古くなった場合は使わないことの確認:
      // - 'entry changed': 更新後に起動用エントリーが別の版（1.0.0）へ付け替えられ、履歴の toVersion と
      //   現在の有効版が一致しない。
      // - 'target missing': 戻り先の 1.0.0 の実行ファイルが削除されている。
      // どちらもネットワークを使わずに '--to' を案内するエラーになること。
      const f = fixture();
      await mkdir(f.paths.binDir, { recursive: true });
      await mkdir(join(directory, 'entry'));
      const previous = join(f.paths.binDir, 'qwen-1.0.0');
      await writeFile(previous, 'previous active');
      await symlink(previous, f.paths.linkPath);
      await f.service.update();
      if (scenario === 'entry changed') {
        await rm(f.paths.linkPath);
        await symlink(previous, f.paths.linkPath);
      } else {
        await rm(previous);
      }
      f.getArtifact.mockClear();

      await expect(f.service.rollback({ previous: true })).rejects.toThrow('--to');
      expect(f.getArtifact).not.toHaveBeenCalled();
    },
  );

  // 【補足】bootstrap（インストーラー自身が持つ検証済み実行ファイル）の版が選択された版と一致すれば、
  // ダウンロードせずにそれを配置すること。元の bootstrap ファイルは移動されず残り、
  // インストール元マーカー（curl-bash）が書かれる。古い版の削除は install 中には行わず、
  // 呼び出し元が後で cleanup() を呼んだときに行う（PATH 設定などを済ませてからにするため）。
  // また 'marker' 段階が 'link' 段階より先に完了すること（切り替え後にマーカーが無い状態を作らない）。
  it('installs a matching bootstrap without fetching an archive, and defers version cleanup', async () => {
    const f = fixture();
    const bootstrap = join(directory, 'bootstrap');
    await writeFile(bootstrap, payload);
    await mkdir(f.paths.binDir, { recursive: true });
    for (const version of ['1.0.0', '1.0.1', '1.0.2', '1.0.3'])
      await writeFile(
        join(f.paths.binDir, `qwen-${version}${suffix}`),
        'previous',
      );
    const result = await f.service.install({
      sourceMarker: 'curl-bash',
      bootstrap: async () => ({ version: '1.2.3', binaryPath: bootstrap }),
    });
    expect(result.reused).toBe(false);
    expect(await readFile(f.paths.linkPath, 'utf8')).toBe(payload);
    expect(await readFile(bootstrap, 'utf8')).toBe(payload);
    expect(
      await readFile(join(f.paths.binDir, '.qwen-install-resource'), 'utf8'),
    ).toBe('curl-bash\n');
    expect(f.getArtifact).not.toHaveBeenCalled();
    expect(downloadFile).not.toHaveBeenCalled();
    expect(
      await readFile(join(f.paths.binDir, `qwen-1.0.0${suffix}`), 'utf8'),
    ).toBe('previous');
    await f.service.cleanup(result.version);
    await expect(
      readFile(join(f.paths.binDir, `qwen-1.0.0${suffix}`)),
    ).rejects.toThrow();
    expect(await readFile(f.paths.linkPath, 'utf8')).toBe(payload);
    const stages = f.events
      .filter((e) => e.phase === 'success')
      .map((e) => e.stage);
    expect(stages.indexOf('marker')).toBeLessThan(stages.indexOf('link'));
  });

  // 【補足】対象版が既にローカルにある場合は「修復」として扱い、bootstrap を評価せず（評価されたら
  // 例外を投げるモックで検出）、既存のインストール元マーカーも上書きせず、エントリーと version.txt を
  // 整えるだけであること。
  it('repairs a cached install without evaluating bootstrap, replacing the marker or downloading', async () => {
    const f = fixture();
    await mkdir(f.paths.binDir, { recursive: true });
    await writeFile(join(f.paths.binDir, `qwen-1.2.3${suffix}`), payload);
    await writeFile(
      join(f.paths.binDir, '.qwen-install-resource'),
      'existing-source\n',
    );
    const bootstrap = vi.fn(async () => {
      throw new Error('must not evaluate bootstrap');
    });
    expect(
      await f.service.install({ sourceMarker: 'curl-bash', bootstrap }),
    ).toMatchObject({ reused: true });
    expect(bootstrap).not.toHaveBeenCalled();
    expect(f.getArtifact).not.toHaveBeenCalled();
    expect(
      await readFile(join(f.paths.binDir, '.qwen-install-resource'), 'utf8'),
    ).toBe('existing-source\n');
    expect(await readFile(join(f.paths.binDir, 'version.txt'), 'utf8')).toBe(
      '1.2.3\n',
    );
  });

  // 【補足】bootstrap の版（1.2.2）が選択された版（1.2.3）と異なる場合は、bootstrap を使わず
  // ダウンロードに切り替えること。
  it('downloads when the bootstrap version differs from the selected target', async () => {
    const f = fixture();
    await f.service.install({
      sourceMarker: 'curl-bash',
      bootstrap: async () => ({
        version: '1.2.2',
        binaryPath: '/unused-bootstrap',
      }),
    });
    expect(f.getArtifact).toHaveBeenCalledOnce();
    expect(downloadFile).toHaveBeenCalledOnce();
    expect(await readFile(f.paths.linkPath, 'utf8')).toBe(payload);
  });

  // 【補足】reuseLocal=false（--force 相当）で、bootstrap の実行ファイルが配置先と同じパスの場合、
  // 自分自身へのコピー（実行中ファイルの破損につながる）をしないこと。inode 番号（ino）が
  // 変わらないことで「ファイルが置き換えられていない」ことを確認している。
  it('supports forced bootstrap placement and does not copy a running binary onto itself', async () => {
    const f = fixture({ reuseLocal: false });
    await mkdir(f.paths.binDir, { recursive: true });
    const binaryPath = join(f.paths.binDir, `qwen-1.2.3${suffix}`);
    await writeFile(binaryPath, payload);
    const before = await import('node:fs/promises').then((fs) =>
      fs.stat(binaryPath),
    );
    await f.service.install({
      sourceMarker: 'curl-bash',
      bootstrap: async () => ({ version: '1.2.3', binaryPath }),
    });
    const after = await import('node:fs/promises').then((fs) =>
      fs.stat(binaryPath),
    );
    expect(after.ino).toBe(before.ino);
    expect(downloadFile).not.toHaveBeenCalled();
    expect(await readFile(f.paths.linkPath, 'utf8')).toBe(payload);
  });

  // 【補足】ローカルの実行ファイル名が標準と異なる（qwen-1.2.3.bin）場合でも、nativeVersionStore の
  // findLocalVersion() で見つけてオフラインにロールバックできること。version.txt とマーカーは変えない。
  it('rolls back to an alternate local filename offline without changing the update pointer or marker', async () => {
    const f = fixture();
    await mkdir(f.paths.binDir, { recursive: true });
    await writeFile(join(f.paths.binDir, 'qwen-1.2.3.bin'), payload);
    await writeFile(join(f.paths.binDir, 'version.txt'), '1.5.0\n');
    await writeFile(
      join(f.paths.binDir, '.qwen-install-resource'),
      'curl-bash\n',
    );
    expect(await f.service.rollback()).toMatchObject({
      reused: true,
      binaryPath: join(f.paths.binDir, 'qwen-1.2.3.bin'),
    });
    expect(f.getArtifact).not.toHaveBeenCalled();
    expect(await readFile(join(f.paths.binDir, 'version.txt'), 'utf8')).toBe(
      '1.5.0\n',
    );
    expect(
      await readFile(join(f.paths.binDir, '.qwen-install-resource'), 'utf8'),
    ).toBe('curl-bash\n');
  });

  // 【補足】record.beforeActivate()（切り替え前に必須の記録処理）が失敗したら、ローカルにある版への
  // ロールバックであっても切り替えを行わず、元のエントリーを保つこと。
  it('does not activate an offline rollback when its required record fails', async () => {
    const record = vi.fn(async () => { throw new Error('record unavailable'); });
    const f = fixture({ record: { beforeActivate: record } });
    await mkdir(f.paths.binDir, { recursive: true });
    await mkdir(join(directory, 'entry'), { recursive: true });
    await writeFile(join(f.paths.binDir, `qwen-1.2.3${suffix}`), payload);
    await writeFile(f.paths.linkPath, 'previous entry');
    await expect(f.service.rollback()).rejects.toThrow('record unavailable');
    expect(await readFile(f.paths.linkPath, 'utf8')).toBe('previous entry');
    expect(f.getArtifact).not.toHaveBeenCalled();
  });

  // 【補足】ロールバック先がローカルに無ければダウンロードして有効化すること。その際、
  // version.txt（前方更新用のポインター）やマーカーは書かず、ダウンロードした一時ファイルも残さない。
  it('downloads and activates a missing rollback target without writing a forward-update pointer', async () => {
    const f = fixture();
    expect(await f.service.rollback()).toMatchObject({ reused: false });
    expect(f.getArtifact).toHaveBeenCalledOnce();
    expect(await readFile(f.paths.linkPath, 'utf8')).toBe(payload);
    await expect(
      readFile(join(f.paths.binDir, 'version.txt')),
    ).rejects.toThrow();
    await expect(
      readFile(join(f.paths.binDir, '.qwen-install-resource')),
    ).rejects.toThrow();
    for (const [, temporary] of vi.mocked(downloadFile).mock.calls)
      await expect(readFile(temporary)).rejects.toThrow();
  });

  // 【補足】ロールバック用にダウンロードした成果物の SHA256 検証が失敗した場合、元のエントリーを
  // そのまま保ち、自分が作った一時ファイルは削除すること。
  it('keeps the previous entry active and removes owned downloads after failed rollback verification', async () => {
    const f = fixture();
    await mkdir(f.paths.linkPath.replace(/[^/\\]+$/, ''), { recursive: true });
    await writeFile(f.paths.linkPath, 'previous entry');
    vi.mocked(downloadFile).mockImplementationOnce(async (_url, path) => {
      await writeFile(path, 'corrupted');
    });
    await expect(f.service.rollback()).rejects.toThrow('SHA256 mismatch');
    expect(await readFile(f.paths.linkPath, 'utf8')).toBe('previous entry');
    for (const [, temporary] of vi.mocked(downloadFile).mock.calls)
      await expect(readFile(temporary)).rejects.toThrow();
  });

  // 【補足】実際の tar コマンドで作った .tar.gz を「ダウンロード」させ、共通の展開処理を通して
  // 中の実行ファイルが起動用エントリーに配置されることを確認する（展開処理をモックしない検証）。
  it('extracts a real rollback archive through the common native mechanism', async () => {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const { copyFile } = await import('node:fs/promises');
    const archiveDir = join(directory, 'archive-content');
    await mkdir(archiveDir);
    await writeFile(join(archiveDir, `qwen${suffix}`), payload);
    const archive = join(directory, 'fixture.tar.gz');
    await promisify(execFile)('tar', [
      'czf',
      archive,
      '-C',
      archiveDir,
      `qwen${suffix}`,
    ]);
    const sha256 = createHash('sha256')
      .update(await readFile(archive))
      .digest('hex');
    const f = fixture({
      getArtifact: async () => ({
        os: 'darwin',
        arch: 'arm64',
        url: 'https://example.invalid/fixture.tar.gz',
        sha256,
      }),
    });
    vi.mocked(downloadFile).mockImplementationOnce(async (_url, path) => {
      await copyFile(archive, path);
    });
    await f.service.rollback();
    expect(await readFile(f.paths.linkPath, 'utf8')).toBe(payload);
  });
});
