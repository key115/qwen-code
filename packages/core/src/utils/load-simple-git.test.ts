/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GIT_ENV_RESTORED_KEYS,
  LOADER_ALLOWED_ENVIRONMENT_KEYS,
} from './load-simple-git.js';
import { GIT_METADATA_RESTORE_KEYS } from './git-branches.js';

// 【補足】このファイルの役割: load-simple-git.ts のテスト。
// load-simple-git.ts は Git 操作ライブラリ simple-git を遅延読み込みし、そこから作られるすべての
// git クライアントに次の防御を自動で付ける（呼び出し元は services/gitWorktreeService.ts、extension/github.ts）:
//   - `-c core.fsmonitor=` : リポジトリ設定の fsmonitor フック（任意コマンド実行になりうる）を無効化
//   - `-c log.showSignature=false` : log 出力に署名検証結果が混ざらないようにする
//   - allowUnsafeFsMonitor: 上の fsmonitor 設定を simple-git v4 の安全チェックに拒否させないためのフラグ
//   - allowEnvironment: simple-git v4 の「環境変数ガード」を通す GIT_* 変数の許可リスト
// このテストでは、
//   1. モジュールの形（名前付き export / CommonJS の default のみ / 想定外）への対応と single-flight
//   2. 呼び出し側のオプションを壊さず防御を「最後に」追加すること、全オーバーロードで防御されること
//   3. 実物の simple-git を使い、運用者（operator）が設定した GIT_* 環境変数が子プロセスに届くこと
//   4. gitEnv()（git-branches.ts）が復元する変数とローダーの許可リストが食い違っていないこと
// を確認する。許可リストに漏れがあると、SSH 鍵指定や社内 CA 証明書の設定が消えて git の認証・通信が失敗する。
describe('loadSimpleGit', () => {
  beforeEach(() => {
    // The loader enumerates ambient indexed operator config
    // (GIT_CONFIG_COUNT/KEY_n/VALUE_n/PARAMETERS) into every client's
    // allowlist, so clear it: the exact-allowlist assertions must not
    // depend on the runner's environment.
    //
    // 日本語
    // ローダーは、実行環境に設定済みの「番号付きの運用者向け設定」
    // （GIT_CONFIG_COUNT / KEY_n / VALUE_n / PARAMETERS）を列挙して各クライアントの許可リストに加える。
    // そのためここで消しておく。許可リストを完全一致で検証するアサーションが、テスト実行マシンの
    // 環境変数に左右されないようにするため。
    // 【補足】vi.stubEnv(key, undefined) で一時的に未設定にし、afterEach の vi.unstubAllEnvs() で元に戻る。
    for (const key of Object.keys(process.env)) {
      if (/^GIT_CONFIG_(?:COUNT|PARAMETERS|KEY_\d+|VALUE_\d+)$/i.test(key)) {
        vi.stubEnv(key, undefined);
      }
    }
  });

  // 【補足】ローダーは読み込み結果をモジュールスコープにキャッシュするため、モック解除に加えて
  // vi.resetModules() でモジュールキャッシュを捨て、次のテストで新しい状態から import し直せるようにする。
  afterEach(() => {
    vi.doUnmock('simple-git');
    vi.resetModules();
    vi.unstubAllEnvs();
  });

  // 【補足】並行呼び出しで同じ Promise を返すこと、返された simpleGit を呼ぶと
  // 防御用の config / unsafe / allowEnvironment が自動的に付いて本物（ここではモック）に渡ることを確認。
  it('uses named exports and single-flights concurrent loads', async () => {
    const simpleGit = vi.fn();
    const CheckRepoActions = { IS_REPO_ROOT: 'root' };
    vi.doMock('simple-git', () => ({ CheckRepoActions, simpleGit }));
    const { loadSimpleGit } = await import('./load-simple-git.js');

    const first = loadSimpleGit();
    const second = loadSimpleGit();

    expect(second).toBe(first);
    const loaded = await first;
    expect(loaded.CheckRepoActions).toBe(CheckRepoActions);

    loaded.simpleGit('/repo');
    expect(simpleGit).toHaveBeenCalledWith('/repo', {
      config: ['core.fsmonitor=', 'log.showSignature=false'],
      unsafe: { allowUnsafeFsMonitor: true },
      allowEnvironment: LOADER_ALLOWED_ENVIRONMENT_KEYS,
    });
  });

  it('keeps the guard last and preserves caller options', async () => {
    const simpleGit = vi.fn();
    vi.doMock('simple-git', () => ({
      CheckRepoActions: { IS_REPO_ROOT: 'root' },
      simpleGit,
    }));
    const { loadSimpleGit } = await import('./load-simple-git.js');
    const { simpleGit: guarded } = await loadSimpleGit();

    guarded('/repo', {
      config: ['core.quotepath=false'],
      unsafe: { allowUnsafeHooksPath: true },
    });

    // Git honours the last `-c` for a key, so ours has to come after any the
    // caller supplied.
    // Git は同じキーに複数の `-c` があると最後のものを採用するので、防御用の設定は
    // 呼び出し側が渡した設定より後ろに置かなければならない。
    // 【補足】呼び出し側の unsafe オプション（allowUnsafeHooksPath）も消さずにマージされることも確認している。
    expect(simpleGit).toHaveBeenCalledWith('/repo', {
      config: [
        'core.quotepath=false',
        'core.fsmonitor=',
        'log.showSignature=false',
      ],
      unsafe: { allowUnsafeHooksPath: true, allowUnsafeFsMonitor: true },
      allowEnvironment: LOADER_ALLOWED_ENVIRONMENT_KEYS,
    });
  });

  // 【補足】simpleGit() には (baseDir, options)・(options のみ)・(引数なし) の複数の呼び方
  // （オーバーロード）がある。どの呼び方でも防御が漏れなく付くことを確認する。
  it('guards the options-only and no-argument overloads', async () => {
    const simpleGit = vi.fn();
    vi.doMock('simple-git', () => ({
      CheckRepoActions: { IS_REPO_ROOT: 'root' },
      simpleGit,
    }));
    const { loadSimpleGit } = await import('./load-simple-git.js');
    const { simpleGit: guarded } = await loadSimpleGit();

    guarded({ baseDir: '/repo' });
    expect(simpleGit).toHaveBeenLastCalledWith({
      baseDir: '/repo',
      config: ['core.fsmonitor=', 'log.showSignature=false'],
      unsafe: { allowUnsafeFsMonitor: true },
      allowEnvironment: LOADER_ALLOWED_ENVIRONMENT_KEYS,
    });

    guarded();
    expect(simpleGit).toHaveBeenLastCalledWith({
      config: ['core.fsmonitor=', 'log.showSignature=false'],
      unsafe: { allowUnsafeFsMonitor: true },
      allowEnvironment: LOADER_ALLOWED_ENVIRONMENT_KEYS,
    });
  });

  // 【補足】バンドル後などに CommonJS 形式で読み込まれ、名前付き export が undefined で
  // 実体が `default` にしか無い場合も、default から取り出して使えることを確認。
  // simple-git の CJS 版は「関数そのものに CheckRepoActions や simpleGit がぶら下がる」形なので、
  // Object.assign でその形を再現している。
  it('unwraps a default-only CommonJS chunk', async () => {
    const simpleGit = Object.assign(vi.fn(), {
      CheckRepoActions: { IS_REPO_ROOT: 'root' },
    });
    Object.assign(simpleGit, { simpleGit });
    vi.doMock('simple-git', () => ({
      CheckRepoActions: undefined,
      simpleGit: undefined,
      default: simpleGit,
    }));
    const { loadSimpleGit } = await import('./load-simple-git.js');

    const loaded = await loadSimpleGit();
    expect(loaded.CheckRepoActions).toBe(simpleGit.CheckRepoActions);
    loaded.simpleGit('/repo');
    expect(simpleGit).toHaveBeenCalledWith('/repo', {
      config: ['core.fsmonitor=', 'log.showSignature=false'],
      unsafe: { allowUnsafeFsMonitor: true },
      allowEnvironment: LOADER_ALLOWED_ENVIRONMENT_KEYS,
    });
  });

  it('rejects an unexpected module shape', async () => {
    vi.doMock('simple-git', () => ({
      CheckRepoActions: undefined,
      simpleGit: undefined,
      default: {},
    }));
    const { loadSimpleGit } = await import('./load-simple-git.js');

    await expect(loadSimpleGit()).rejects.toThrow(
      'simple-git module does not match the expected API',
    );
  });

  it('lets gitEnv-restored guarded variables through the v4 env guard', async () => {
    // Unmocked: the real simple-git v4 client throws on a task env naming a
    // guarded variable the client did not opt into. gitEnv() restores these
    // operator-set variables by design, so the loader must name them.
    //
    // 日本語
    // モックなし（本物の simple-git を使う）: simple-git v4 のクライアントは、タスクに渡す環境変数に
    // 「ガード対象」の変数が含まれていて、クライアントがそれを許可していないと例外を投げる。
    // gitEnv() は運用者が設定したこれらの変数を意図的に復元するので、ローダーはそれらを許可リストに挙げておく必要がある。
    // 【補足】ここでは CA 証明書パスと作者名を設定し、`.env(gitEnv())` 付きで実際に `git version` が成功するかを見る。
    vi.stubEnv('GIT_SSL_CAINFO', '/tmp/ci-test-ca.pem');
    vi.stubEnv('GIT_AUTHOR_NAME', 'CI User');
    const { loadSimpleGit } = await import('./load-simple-git.js');
    const { gitEnv } = await import('./git-branches.js');
    const { simpleGit: guarded } = await loadSimpleGit();

    const git = guarded().env(gitEnv());
    expect(gitEnv()['GIT_SSL_CAINFO']).toBe('/tmp/ci-test-ca.pem');
    expect(gitEnv()['GIT_AUTHOR_NAME']).toBe('CI User');
    await expect(git.version()).resolves.toBeDefined();
  });

  // The witness is a POSIX shell script: Windows has no `#!/bin/sh` and the
  // batch equivalent would test cmd.exe quoting rather than the env guard.
  // 確認役（witness）は POSIX シェルスクリプトである。Windows には `#!/bin/sh` がなく、
  // バッチファイルで代用すると環境変数ガードではなく cmd.exe のクォート処理を試験することになってしまう。
  // 【補足】そのため Windows ではこのテストをスキップする（it.skipIf）。
  it.skipIf(process.platform === 'win32')(
    'keeps the ambient operator configuration for clients that never set .env()',
    async () => {
      // Unmocked: v4's guard deletes every guarded key the client did not name,
      // not only the ones a task env sets. The extension git client returns
      // before `.env()` on the default policy, so an operator's SSH identity,
      // TLS client certificate, no-prompt switch and dedicated global config
      // have to survive in the child or the install fails (publickey denial,
      // TLS handshake failure, the #13447 /dev/tty hang, lost credentials).
      //
      // 日本語
      // モックなし: v4 のガードは、タスク用環境変数で設定されたものだけでなく、クライアントが
      // 許可リストに挙げていないガード対象キーをすべて削除する。拡張機能用の git クライアントは
      // 既定のポリシーでは `.env()` を呼ぶ前に return するので、運用者の SSH 鍵指定、TLS クライアント証明書、
      // プロンプト抑止スイッチ、専用のグローバル設定ファイルが子プロセスまで残っていなければならない。
      // 残らないとインストールが失敗する（publickey 拒否、TLS ハンドシェイク失敗、#13447 の /dev/tty での
      // ハング、認証情報の喪失）。
      // 【補足】手順:
      //   1. 受け取った環境変数をファイルに書き出して終了する偽の git（shim）を作る
      //   2. 運用者の設定を模した環境変数（ambient）をセットする
      //   3. binary: shim を指定したクライアントで git を実行させる
      //   4. 書き出された環境変数に、ambient の全キー=値が含まれているかを検査する
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-env-shim-'));
      const shim = path.join(dir, 'shim');
      const dump = path.join(dir, 'env.txt');
      const ambient = {
        GIT_SSH_COMMAND: 'ssh -i /tmp/operator-key',
        GIT_SSL_CERT: '/tmp/operator-client.pem',
        GIT_SSL_KEY: '/tmp/operator-client.key',
        GIT_SSH_VARIANT: 'ssh',
        GIT_TERMINAL_PROMPT: '0',
        GIT_CONFIG_GLOBAL: '/tmp/operator-gitconfig',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_SYSTEM: '/tmp/operator-system-gitconfig',
        // The indexed command-scoped config: an operator's safe.directory
        // answer to dubious ownership or an injected credential header.
        // allowEnvironment matches exact lowercase names with no wildcard,
        // so the loader must enumerate the ambient instances — dropping
        // that enumeration turns this red.
        // 番号付きのコマンド単位の設定: 所有者が疑わしいディレクトリに対する運用者の safe.directory 指定や、
        // 注入された認証ヘッダーなど。allowEnvironment はワイルドカードなしの小文字の完全一致名で照合するので、
        // ローダーは実際に存在する番号付き変数を列挙しなければならない。その列挙をやめるとこのテストが失敗する。
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'safe.directory',
        GIT_CONFIG_VALUE_0: '/data/team-checkout',
        GIT_CONFIG_PARAMETERS: "'safe.directory'=*",
      };
      fs.writeFileSync(shim, `#!/bin/sh\nenv > '${dump}'\nexit 1\n`);
      fs.chmodSync(shim, 0o755);
      try {
        for (const [key, value] of Object.entries(ambient)) {
          vi.stubEnv(key, value);
        }
        const { loadSimpleGit } = await import('./load-simple-git.js');
        const { simpleGit: guarded } = await loadSimpleGit();

        const git = guarded({ binary: shim });
        // The shim exits non-zero on purpose; what matters is the environment
        // its child received, not how simple-git reports the failure.
        // shim はわざと非ゼロで終了する。重要なのは子プロセスが受け取った環境変数であって、
        // simple-git がその失敗をどう報告するかではない。
        await git.raw(['version']).catch(() => undefined);
        const childEnv = fs.readFileSync(dump, 'utf8');
        for (const [key, value] of Object.entries(ambient)) {
          expect(childEnv).toContain(`${key}=${value}`);
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it('allowlists every guarded key gitEnv() restores', async () => {
    // Stub from the exported restore set, not from the loader's constant:
    // adding a key to gitEnv()'s set without mirroring it into the loader
    // must turn this red, which a stub list copied from the constant cannot
    // do (the new key would never appear in gitEnv()'s output here).
    //
    // 日本語
    // スタブする変数はローダーの定数からではなく、git-branches.ts が export する復元対象の集合から作る。
    // gitEnv() 側の集合にキーを追加したのにローダーへ反映し忘れた場合、このテストを失敗させたいからである。
    // ローダーの定数をコピーしたスタブ一覧では、その新しいキーがここでの gitEnv() の出力に現れず、検出できない。
    for (const key of GIT_METADATA_RESTORE_KEYS) {
      vi.stubEnv(key, `stub-${key}`);
    }
    vi.stubEnv('GIT_ALLOW_PROTOCOL', 'https:ssh');
    const { gitEnv } = await import('./git-branches.js');

    const restored = Object.keys(gitEnv()).filter((key) =>
      key.startsWith('GIT_'),
    );
    expect(restored.sort()).toEqual([...GIT_ENV_RESTORED_KEYS].sort());
    // The loader's own list is what reaches allowEnvironment; deriving both
    // sides from the same constant would keep a dropped key green.
    // allowEnvironment に実際に渡るのはローダー自身の一覧である。両辺を同じ定数から作ると、
    // キーが抜け落ちてもテストが通ってしまう。
    expect(LOADER_ALLOWED_ENVIRONMENT_KEYS).toEqual(
      expect.arrayContaining(restored),
    );
  });
});
