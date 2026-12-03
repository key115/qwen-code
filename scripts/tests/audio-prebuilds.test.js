/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: .github/scripts/audio-prebuilds.mjs の単体テスト。このヘルパーは
// release.yml から呼ばれ、packages/audio-capture のネイティブバイナリ（prebuild）を再利用するために
// 次の 3 つを担う:
// 1. audioPrebuildKey(): ビルド入力（ソース、lockfile、ビルド用ワークフロー等）の指紋（ハッシュ）を計算する。
// 2. validateAudioPrebuilds(): ダウンロードした成果物に 5 プラットフォーム分の audio.node が正しく揃っているか検査する。
// 3. findAudioArtifact() / verifyAudioArtifact(): GitHub API で過去の成果物を探し、信頼できる出自
//    （main ブランチの正規リリース実行で作られた、期限切れでない）かを確認する。
// 指紋が甘いと古いバイナリを誤って再利用し、出自確認が甘いとフォーク等の悪意ある成果物を公開しかねないため、
// 「再利用してはいけないケース」を重点的にテストしている。
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AUDIO_SELECTION_MARGIN_MS,
  AUDIO_TARGETS,
  audioPrebuildKey,
  findAudioArtifact,
  validateAudioPrebuilds,
  verifyAudioArtifact,
} from '../../.github/scripts/audio-prebuilds.mjs';

// 【補足】テストごとに一時ディレクトリを作り、afterEach でまとめて削除する仕組み。
// splice(0) は配列の全要素を取り出して空にする（次のテストに持ち越さないため）。
// vi.restoreAllMocks() は vi.spyOn で差し替えた Date.now などを元に戻す。
const directories = [];
const temporary = () => {
  const path = mkdtempSync(join(tmpdir(), 'audio-prebuilds-'));
  directories.push(path);
  return path;
};
afterEach(() => {
  vi.restoreAllMocks();
  directories
    .splice(0)
    .forEach((path) => rmSync(path, { recursive: true, force: true }));
});
// 【補足】中間ディレクトリを作りつつファイルを書き込むヘルパー。
const write = (root, path, content) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
};

// 【補足】指紋（identity / cache key）の計算を検証するテスト群。
describe('audio prebuild identity', () => {
  // 【補足】一時ディレクトリに本物の git リポジトリを作り、指紋の入力になるファイル一式をコミットする。
  // audioPrebuildKey は git ls-tree でコミット済みの内容を読むため、実際の git が必要。
  // 戻り値の commit() で追加コミット、key() で HEAD の指紋を得られる。
  function fixture() {
    const root = temporary();
    const git = (...args) =>
      execFileSync('git', args, {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
    git('init', '-b', 'main');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.com');
    for (const [path, content] of Object.entries({
      'package.json': '{"version":"1.0.0","packageManager":"pnpm@11.24.0"}',
      'packages/audio-capture/package.json':
        '{"name":"audio","version":"1.0.0","scripts":{"prebuildify":"prebuildify --napi"}}',
      'packages/audio-capture/native/audio.cc': 'native source',
      'packages/audio-capture/binding.gyp': 'binding',
      'packages/audio-capture/install.js': 'install',
      'pnpm-lock.yaml': 'locked dependencies',
      'pnpm-workspace.yaml': 'workspace settings',
      '.pnpmfile.mjs': 'dependency hook',
      '.npmrc': 'registry=https://registry.npmjs.org',
      '.github/workflows/audio-capture-prebuilds.yml': 'native workflow',
      '.github/scripts/audio-prebuilds.mjs': 'trusted helper',
    }))
      write(root, path, content);
    const commit = () => {
      git('add', '.');
      git('commit', '-m', 'fixture');
      return git('rev-parse', 'HEAD');
    };
    const ref = commit();
    return {
      root,
      git,
      ref,
      commit,
      key: () => audioPrebuildKey(root, 'HEAD', root),
    };
  }

  // 【補足】1) バージョン番号だけの変更（リリースごとに必ず変わる）では指紋が変わらないこと、
  // 2) 未コミットの変更（dirty なファイル）は無視され、コミットして初めて指紋が変わること、
  // 3) 古いコミット（f.ref）を指定すれば元の指紋が再現されること、を確認する。
  it('ignores release versions and uses the selected commit rather than dirty files', () => {
    const f = fixture();
    const key = f.key();
    write(
      f.root,
      'packages/audio-capture/package.json',
      '{"name":"audio","version":"2.0.0","scripts":{"prebuildify":"prebuildify --napi"}}',
    );
    write(
      f.root,
      'package.json',
      '{"version":"2.0.0","packageManager":"pnpm@11.24.0"}',
    );
    f.commit();
    expect(f.key()).toBe(key);
    write(f.root, 'packages/audio-capture/native/audio.cc', 'changed');
    expect(f.key()).toBe(key);
    f.commit();
    expect(f.key()).not.toBe(key);
    expect(audioPrebuildKey(f.root, f.ref, f.root)).toBe(key);
  });

  // 【補足】ネイティブビルドの結果に影響しうる入力ファイルのどれか 1 つでも変われば、
  // 指紋が変わって再利用が無効になること。
  it.each([
    'packages/audio-capture/binding.gyp',
    'packages/audio-capture/install.js',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    '.pnpmfile.mjs',
    '.npmrc',
    '.github/workflows/audio-capture-prebuilds.yml',
    '.github/scripts/audio-prebuilds.mjs',
  ])('invalidates reuse for %s', (path) => {
    const f = fixture();
    const key = f.key();
    write(f.root, path, 'changed input');
    f.commit();
    expect(f.key()).not.toBe(key);
  });

  // 【補足】package.json のうち、ビルドスクリプト（prebuildify）やパッケージマネージャーのバージョンの変更は
  // ビルド結果に影響しうるので指紋を変えること（バージョン番号とは扱いが異なる）。
  it('invalidates changed package scripts and package manager versions', () => {
    const f = fixture();
    const key = f.key();
    write(
      f.root,
      'packages/audio-capture/package.json',
      '{"name":"audio","version":"1.0.0","scripts":{"prebuildify":"different"}}',
    );
    f.commit();
    const changedScript = f.key();
    expect(changedScript).not.toBe(key);
    write(f.root, 'package.json', '{"packageManager":"pnpm@12.0.0"}');
    f.commit();
    expect(f.key()).not.toBe(changedScript);
  });

  // 【補足】ビルド用ワークフローとヘルパーは、リリース対象の ref ではなく「ワークフローを実行している
  // チェックアウト（workflowRoot）」側の内容で指紋を取ること。リリース ref 側の同名ファイルを
  // 編集しても指紋は変わらず、実際にビルドに使われるワークフロー側が変われば指紋が変わる。
  it('fingerprints the workflow checkout separately from the release ref', () => {
    const f = fixture();
    const workflowRoot = temporary();
    write(
      workflowRoot,
      '.github/scripts/audio-prebuilds.mjs',
      'trusted helper',
    );
    const path = '.github/workflows/audio-capture-prebuilds.yml';
    write(workflowRoot, path, 'workflow at dispatch');
    const key = audioPrebuildKey(f.root, f.ref, workflowRoot);
    write(f.root, path, 'unrelated release checkout edit');
    expect(audioPrebuildKey(f.root, f.ref, workflowRoot)).toBe(key);
    write(workflowRoot, path, 'updated native toolchain');
    expect(audioPrebuildKey(f.root, f.ref, workflowRoot)).not.toBe(key);
  });

  // 【補足】pnpm-lock.yaml のない古い ref では依存関係が固定されていないため、再利用不可（空文字）を返すこと。
  it('does not reuse refs without a native dependency lock', () => {
    const f = fixture();
    f.git('rm', 'pnpm-lock.yaml');
    f.commit();
    expect(f.key()).toBe('');
  });

  // 【補足】4MB の巨大なヘッダーファイルでも、子プロセス出力のバッファ上限（execFileSync の maxBuffer）
  // に引っかからずに指紋を計算できること。ファイル本体ではなく git の blob ID を使って計算しているため。
  it('fingerprints large native headers without a child-process buffer limit', () => {
    const f = fixture();
    const path = 'packages/audio-capture/native/miniaudio.h';
    write(f.root, path, 'x'.repeat(4 * 1024 * 1024));
    f.commit();
    const key = f.key();
    write(f.root, path, 'y'.repeat(4 * 1024 * 1024));
    f.commit();
    expect(f.key()).not.toBe(key);
  });
});

// 【補足】ダウンロードした成果物（ペイロード）の完全性検証テスト群。
describe('audio prebuild payload', () => {
  const targets = [
    'darwin-arm64',
    'darwin-x64',
    'linux-arm64',
    'linux-x64',
    'win32-x64',
  ];
  const fixture = () => {
    const root = temporary();
    for (const target of targets)
      write(root, `${target}/audio.node`, 'native binary');
    return root;
  };
  // 【補足】5 ターゲットすべてに空でない audio.node があれば合格。
  it('accepts all five nonempty targets', () => {
    expect(AUDIO_TARGETS).toEqual(targets);
    expect(() => validateAudioPrebuilds(fixture())).not.toThrow();
  });
  // 【補足】どれか 1 ターゲットでも欠けていれば不合格（欠けたまま公開すると、その OS で動かなくなる）。
  it.each(AUDIO_TARGETS)('rejects missing %s', (target) => {
    const root = fixture();
    rmSync(join(root, target), { recursive: true });
    expect(() => validateAudioPrebuilds(root)).toThrow();
  });
  // 【補足】空のバイナリ、想定外の余分なファイル（悪意あるコードの混入を防ぐ）、
  // シンボリックリンク（別プラットフォームのバイナリを指している可能性）はいずれも不合格。
  it.each(['empty', 'extra', 'symlink'])('rejects %s binaries', (kind) => {
    const root = fixture();
    if (kind === 'empty') write(root, 'linux-x64/audio.node', '');
    if (kind === 'extra') write(root, 'linux-x64/unexpected.js', 'code');
    if (kind === 'symlink') {
      rmSync(join(root, 'linux-x64/audio.node'));
      symlinkSync(
        join(root, 'linux-arm64/audio.node'),
        join(root, 'linux-x64/audio.node'),
      );
    }
    expect(() => validateAudioPrebuilds(root)).toThrow();
  });
  // 【補足】プラットフォームのディレクトリ自体がシンボリックリンク（Windows ではジャンクション）の場合も不合格。
  it('rejects symlinked platform directories', () => {
    const root = fixture();
    rmSync(join(root, 'linux-x64'), { recursive: true });
    symlinkSync(join(root, 'linux-arm64'), join(root, 'linux-x64'), 'junction');
    expect(() => validateAudioPrebuilds(root)).toThrow();
  });
});

// 【補足】成果物の出自（provenance）検証テスト群。GitHub API（Octokit 相当の github.rest.actions）は
// vi.fn() のモックで差し替え、正常な成果物（artifact）とそれを作った実行（run）を fixture で用意して、
// 1 項目ずつ不正な値に変えて拒否されることを確認する。
describe('audio artifact provenance', () => {
  const repo = { owner: 'QwenLM', repo: 'qwen-code' };
  const fixture = () => {
    const artifact = {
      id: 12,
      name: 'audio-capture-prebuilds-key',
      expired: false,
      expires_at: '2100-01-01T00:00:00Z',
      workflow_run: {
        id: 34,
        head_branch: 'main',
        repository_id: 1,
        head_repository_id: 1,
      },
    };
    const run = {
      id: 34,
      status: 'completed',
      conclusion: 'success',
      head_branch: 'main',
      path: '.github/workflows/release.yml',
      event: 'workflow_dispatch',
      repository: { full_name: 'QwenLM/qwen-code' },
      head_repository: { full_name: 'QwenLM/qwen-code' },
    };
    const github = {
      rest: {
        actions: {
          getWorkflowRun: vi.fn(async () => ({ data: run })),
          listArtifactsForRepo: vi.fn(async () => ({
            data: { artifacts: [artifact] },
          })),
        },
      },
    };
    return { artifact, run, github };
  };
  // 【補足】main ブランチで成功した正規リリース実行（手動実行・定期実行のどちらでも）の成果物なら、
  // 不変（immutable）な artifact ID と run ID を返すこと。
  it.each(['workflow_dispatch', 'schedule'])(
    'selects an immutable artifact ID from a successful main %s release',
    async (event) => {
      const f = fixture();
      f.run.event = event;
      await expect(
        findAudioArtifact(f.github, repo, 'key', vi.fn()),
      ).resolves.toEqual({ artifact_id: 12, run_id: 34 });
    },
  );
  // 【補足】期限切れ、期限日時が不正/過去、名前が指紋と一致しない成果物は拒否すること。
  it.each([
    ['expired', true],
    ['expires_at', 'invalid'],
    ['expires_at', new Date(Date.now() - 1000).toISOString()],
    ['name', 'other'],
  ])('rejects artifact %s=%s', async (field, value) => {
    const f = fixture();
    f.artifact[field] = value;
    await expect(
      verifyAudioArtifact(f.github, repo, f.artifact, 'key'),
    ).rejects.toThrow();
  });
  // 【補足】期限までの余裕（selection margin = 48 時間）の扱い。
  // 選ぶ時点（prepare ジョブ）では「リリースが終わるまで期限が持つ」よう 48 時間以上の余裕を要求するが、
  // 一度選んだ後に利用側ジョブで再検証するときは余裕を要求しない（期限内であればよい）。
  // Date.now をモックして「現在時刻」を固定している。
  it('requires selection headroom but consumes any unexpired artifact', async () => {
    const f = fixture();
    const now = Date.parse('2026-10-29T00:00:00Z');
    vi.spyOn(Date, 'now').mockReturnValue(now);
    expect(AUDIO_SELECTION_MARGIN_MS).toBe(48 * 60 * 60 * 1000);
    // Just over the selection margin: chosen by prepare, then consumed later.
    // 選択マージンをわずかに超える成果物: prepare で選ばれ、後で利用される。
    f.artifact.expires_at = new Date(
      now + AUDIO_SELECTION_MARGIN_MS + 60_000,
    ).toISOString();
    await expect(
      verifyAudioArtifact(
        f.github,
        repo,
        f.artifact,
        'key',
        now,
        AUDIO_SELECTION_MARGIN_MS,
      ),
    ).resolves.toEqual({ artifact_id: 12, run_id: 34 });
    await expect(
      findAudioArtifact(f.github, repo, 'key', vi.fn()),
    ).resolves.toEqual({ artifact_id: 12, run_id: 34 });
    // The downstream consumers re-verify after the release has already
    // committed to reuse and skipped the fresh build, so they must not
    // re-apply the margin: the same artifact still has ~48h left.
    //
    // 日本語
    // 下流の利用側ジョブが再検証するのは、リリースがすでに再利用を決めて新規ビルドをスキップした後なので、
    // マージンを再適用してはならない: 同じ成果物にはまだ約 48 時間の期限が残っている。
    await expect(
      verifyAudioArtifact(f.github, repo, f.artifact, 'key', now + 120_000),
    ).resolves.toEqual({ artifact_id: 12, run_id: 34 });
    // Too thin to survive the release: never selected in the first place.
    // リリースが終わるまで持たないほど期限が近い: そもそも最初から選ばれない。
    f.artifact.expires_at = new Date(now + 60_000).toISOString();
    await expect(
      verifyAudioArtifact(
        f.github,
        repo,
        f.artifact,
        'key',
        now,
        AUDIO_SELECTION_MARGIN_MS,
      ),
    ).rejects.toThrow();
    await expect(
      findAudioArtifact(f.github, repo, 'key', vi.fn()),
    ).resolves.toBeUndefined();
  });
  // 【補足】成果物を作った実行（producer run）が、失敗・実行中・main 以外のブランチ・別ワークフロー・
  // pull_request イベント・フォークからの実行のいずれかなら拒否すること。
  // 特に pull_request やフォークは外部の人が任意のコードを走らせられるため、その成果物を公開物に混ぜてはいけない。
  it.each([
    ['conclusion', 'failure'],
    ['status', 'in_progress'],
    ['head_branch', 'feature'],
    ['path', '.github/workflows/ci.yml'],
    ['event', 'pull_request'],
    ['head_repository', { full_name: 'attacker/fork' }],
  ])('rejects producer %s', async (field, value) => {
    const f = fixture();
    f.run[field] = value;
    await expect(
      verifyAudioArtifact(f.github, repo, f.artifact, 'key'),
    ).rejects.toThrow();
  });
  // 【補足】成果物のメタデータだけでフォーク由来と分かる場合は、実行情報を API で取得する前に拒否すること
  // （不要な API 呼び出しをしない）。
  it('rejects a fork artifact before requesting its run', async () => {
    const f = fixture();
    f.artifact.workflow_run.head_repository_id = 2;
    await expect(
      verifyAudioArtifact(f.github, repo, f.artifact, 'key'),
    ).rejects.toThrow();
    expect(f.github.rest.actions.getWorkflowRun).not.toHaveBeenCalled();
  });
  // 【補足】API 障害時は例外を投げずに undefined（再利用なし = 新規ビルドへフォールバック）を返し、
  // 複数候補のうち不正なもの（期限切れ）は警告を出して飛ばし、次の正当な候補を選ぶこと。
  // warn は 2 回（API 失敗 1 回 + 期限切れ候補 1 回）呼ばれる。
  it('falls back on API failure and skips rejected candidates', async () => {
    const f = fixture();
    const warn = vi.fn();
    f.github.rest.actions.listArtifactsForRepo.mockRejectedValueOnce(
      new Error('offline'),
    );
    await expect(
      findAudioArtifact(f.github, repo, 'key', warn),
    ).resolves.toBeUndefined();
    f.github.rest.actions.listArtifactsForRepo.mockResolvedValueOnce({
      data: {
        artifacts: [{ ...f.artifact, id: 13, expired: true }, f.artifact],
      },
    });
    await expect(
      findAudioArtifact(f.github, repo, 'key', warn),
    ).resolves.toEqual({ artifact_id: 12, run_id: 34 });
    expect(warn).toHaveBeenCalledTimes(2);
  });
});
