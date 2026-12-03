/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import { ideContextStore } from '@qwen-code/qwen-code-core';
import {
  evaluateDaemonWorkflowAncestorTrust,
  evaluateDaemonWorkspaceTrust,
  readDaemonTrustPolicySnapshot,
  type DaemonTrustPolicySnapshot,
} from './daemon-trust-policy.js';
import { TrustLevel } from './trustedFolders.js';

// 【補足】このファイルの役割: daemon-trust-policy.ts の単体テスト。デーモン（`qwen serve`）が使う
// 「フォルダー信頼（folder trust）」ポリシーの読み取りと判定を検証する。
// - readDaemonTrustPolicySnapshot(): システム設定・ユーザー設定・システム既定値の security.folderTrust.enabled と
//   trustedFolders.json を読み、判定に必要な情報を 1 つのスナップショット（revision 付き）にまとめる。
// - evaluateDaemonWorkspaceTrust(): スナップショットから、あるワークスペースが信頼済みかを判定する。
// - evaluateDaemonWorkflowAncestorTrust(): ワークフローを実行するディレクトリの祖先ディレクトリを個別に判定する。
// 呼び出し元は packages/cli/src/serve/run-qwen-serve.ts など。信頼されていないフォルダーではフックや
// プロジェクト設定などの危険になりうる機能を制限するため、判定ミスはセキュリティに直結する。
// 基本方針は「迷ったら信頼しない（フェイルクローズ）」。
// 【補足】ファイルシステムと設定パスをモックし、実ファイルを使わずに /config/*.json の内容を自由に与える。
// node:fs/promises は自動モック（全関数がモック化）にし、installFiles() で lstat/readFile の振る舞いを定義する。
// trustedFolders.js は本物を使いつつ、保存先パスだけ差し替える（部分モック）。
vi.mock('node:fs/promises');
vi.mock('./settings.js', () => ({
  getUserSettingsPath: () => '/config/user.json',
  getSystemSettingsPath: () => '/config/system.json',
  getSystemDefaultsPath: () => '/config/system-defaults.json',
}));
vi.mock('./trustedFolders.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./trustedFolders.js')>();
  return { ...actual, getTrustedFoldersPath: () => '/config/trusted.json' };
});

const mockedFs = vi.mocked(fs);

// 【補足】evaluateDaemonWorkflowAncestorTrust() のテスト。戻り値は ancestorDirs と同じ順序の boolean 配列
// （ここでは [/work/repo/packages の判定, /work/repo の判定]）。
// query の ideScopeCwd は IDE が信頼状態を判断しているワークスペース（デーモンの起動ディレクトリ）を表す。
// snapshot() は既定値（/work/repo を信頼）に overrides を上書きして作るヘルパー。`Partial<T>` は全プロパティを省略可能にした型。
describe('daemon workflow ancestor trust policy', () => {
  const query = {
    workspaceCwd: '/work/repo/packages/app',
    canonicalTargetDir: '/work/repo/packages/app',
    ancestorDirs: ['/work/repo/packages', '/work/repo'],
    ideScopeCwd: '/work/primary',
  };
  const snapshot = (
    overrides: Partial<DaemonTrustPolicySnapshot> = {},
  ): DaemonTrustPolicySnapshot => ({
    revision: 'one',
    folderTrustEnabled: true,
    ideTrust: undefined,
    trustedFolders: { '/work/repo': TrustLevel.TRUST_FOLDER },
    ...overrides,
  });

  // 【補足】祖先を信頼するには「対象ディレクトリ自身が信頼済み」かつ「各祖先にも信頼規則が及ぶ」必要がある。
  // 1. /work/repo を信頼 → 配下の対象も祖先 2 つも信頼 → [true, true]
  // 2. 対象だけを信頼 → 祖先には規則が無い → [false, false]
  // 3. /work/repo は信頼だが対象を明示的に不信頼 → 対象が信頼されないので全体を拒否 → [false, false]
  it('requires a target grant and separate ancestor grants', () => {
    expect(evaluateDaemonWorkflowAncestorTrust(snapshot(), query)).toEqual([
      true,
      true,
    ]);
    expect(
      evaluateDaemonWorkflowAncestorTrust(
        snapshot({
          trustedFolders: {
            [query.canonicalTargetDir]: TrustLevel.TRUST_FOLDER,
          },
        }),
        query,
      ),
    ).toEqual([false, false]);
    expect(
      evaluateDaemonWorkflowAncestorTrust(
        snapshot({
          trustedFolders: {
            '/work/repo': TrustLevel.TRUST_FOLDER,
            [query.canonicalTargetDir]: TrustLevel.DO_NOT_TRUST,
          },
        }),
        query,
      ),
    ).toEqual([false, false]);
  });

  // 【補足】通常のフォルダー信頼と同じ優先規則（より具体的なパスの規則が勝つ）と、TRUST_PARENT（親ディレクトリごと信頼）の意味を再利用していることを確認する。
  // 1. packages を不信頼・repo を信頼 → packages は false、repo は true
  // 2. 対象に TRUST_PARENT → 親の packages は信頼されるが、さらに上の repo は信頼されない → [true, false]
  it('reuses rule precedence and TRUST_PARENT semantics', () => {
    expect(
      evaluateDaemonWorkflowAncestorTrust(
        snapshot({
          trustedFolders: {
            [query.canonicalTargetDir]: TrustLevel.TRUST_FOLDER,
            '/work/repo': TrustLevel.TRUST_FOLDER,
            '/work/repo/packages': TrustLevel.DO_NOT_TRUST,
          },
        }),
        query,
      ),
    ).toEqual([false, true]);
    expect(
      evaluateDaemonWorkflowAncestorTrust(
        snapshot({
          trustedFolders: {
            [query.canonicalTargetDir]: TrustLevel.TRUST_PARENT,
          },
        }),
        query,
      ),
    ).toEqual([true, false]);
  });

  // 【補足】IDE が「信頼済み」と言っても、フォルダー規則の代わりにはならず、明示的な不信頼も覆さない。
  // 祖先ディレクトリの信頼は IDE の判断範囲外なので、ファイルの規則だけで決める。
  it('never lets IDE true replace folder rules or override distrust', () => {
    expect(
      evaluateDaemonWorkflowAncestorTrust(
        snapshot({ ideTrust: true, trustedFolders: {} }),
        { ...query, ideScopeCwd: query.workspaceCwd },
      ),
    ).toEqual([false, false]);
    expect(
      evaluateDaemonWorkflowAncestorTrust(
        snapshot({
          ideTrust: true,
          trustedFolders: { '/work/repo': TrustLevel.DO_NOT_TRUST },
        }),
        query,
      ),
    ).toEqual([false, false]);
  });

  // 【補足】IDE の「未信頼」判定は、IDE が見ているワークスペース（ideScopeCwd）に関係する場合だけ効く。
  // 無関係なワークスペースの判定には影響しないが、起動ワークスペースまたは対象が一致すれば全体を拒否する。
  it('scopes IDE false to the launch workspace or current target', () => {
    const policy = snapshot({ ideTrust: false });
    expect(evaluateDaemonWorkflowAncestorTrust(policy, query)).toEqual([
      true,
      true,
    ]);
    expect(
      evaluateDaemonWorkflowAncestorTrust(policy, {
        ...query,
        ideScopeCwd: query.workspaceCwd,
      }),
    ).toEqual([false, false]);
    expect(
      evaluateDaemonWorkflowAncestorTrust(policy, {
        ...query,
        workspaceCwd: '/work/primary',
      }),
    ).toEqual([false, false]);
  });

  it.each(['settingsError', 'trustedFoldersError'] as const)(
    // 【補足】設定または trustedFolders.json の読み取りエラーを含むスナップショットは、IDE が信頼済みでも拒否する（フェイルクローズ）。
    'rejects a %s snapshot even with IDE true',
    (field) => {
      expect(
        evaluateDaemonWorkflowAncestorTrust(
          snapshot({
            ideTrust: true,
            [field]: {
              code: 'trust_policy_invalid',
              path: '/config/invalid',
              message: 'invalid',
            },
          }),
          query,
        ),
      ).toEqual([false, false]);
    },
  );
});

// 【補足】仮想ファイルシステムを用意するヘルパー。files に無いパスは ENOENT（ファイルなし）エラーを投げ、
// あるパスは「通常ファイル・シンボリックリンクではない・内容に応じたサイズ」として lstat に答える。
// 本体はシンボリックリンクや巨大ファイルを拒否するため、lstat で事前確認してから readFile する作りになっている。
function installFiles(files: Record<string, string>): void {
  mockedFs.lstat.mockImplementation(async (filePath) => {
    const key = String(filePath);
    if (!(key in files)) {
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    }
    return {
      isFile: () => true,
      isSymbolicLink: () => false,
      size: Buffer.byteLength(files[key]!),
    } as Awaited<ReturnType<typeof fs.lstat>>;
  });
  mockedFs.readFile.mockImplementation(
    async (filePath) => files[String(filePath)] ?? '',
  );
}

// 【補足】readDaemonTrustPolicySnapshot() と evaluateDaemonWorkspaceTrust() を組み合わせたテスト。
describe('daemon trust policy', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ideContextStore.clear();
  });

  // 【補足】ここから 4 件は folderTrust.enabled の優先順位: システム設定 > ユーザー設定 > システム既定値。
  // フォルダー信頼が無効なら、すべてのワークスペースが source: 'disabled' として信頼済みになる。
  it('uses system folder trust over user', async () => {
    installFiles({
      '/config/user.json': JSON.stringify({
        security: { folderTrust: { enabled: true } },
      }),
      '/config/system.json': JSON.stringify({
        security: { folderTrust: { enabled: false } },
      }),
      '/config/trusted.json': JSON.stringify({
        '/work': TrustLevel.TRUST_FOLDER,
      }),
    });

    const snapshot = await readDaemonTrustPolicySnapshot();
    expect(snapshot.folderTrustEnabled).toBe(false);
    expect(
      evaluateDaemonWorkspaceTrust(snapshot, '/work/project'),
    ).toMatchObject({
      state: 'trusted',
      targetTrusted: true,
      source: 'disabled',
    });
  });

  it('uses system folder trust to enable over user', async () => {
    installFiles({
      '/config/user.json': JSON.stringify({
        security: { folderTrust: { enabled: false } },
      }),
      '/config/system.json': JSON.stringify({
        security: { folderTrust: { enabled: true } },
      }),
      '/config/trusted.json': JSON.stringify({
        '/work': TrustLevel.TRUST_FOLDER,
      }),
    });

    const snapshot = await readDaemonTrustPolicySnapshot();
    expect(snapshot.folderTrustEnabled).toBe(true);
    expect(
      evaluateDaemonWorkspaceTrust(snapshot, '/work/project'),
    ).toMatchObject({
      state: 'trusted',
      targetTrusted: true,
      source: 'file',
    });
  });

  it('uses user folder trust over system defaults', async () => {
    installFiles({
      '/config/user.json': JSON.stringify({
        security: { folderTrust: { enabled: true } },
      }),
      '/config/system.json': '{}',
      '/config/system-defaults.json': JSON.stringify({
        security: { folderTrust: { enabled: false } },
      }),
      '/config/trusted.json': JSON.stringify({
        '/work': TrustLevel.TRUST_FOLDER,
      }),
    });

    const snapshot = await readDaemonTrustPolicySnapshot();
    expect(snapshot.folderTrustEnabled).toBe(true);
    expect(
      evaluateDaemonWorkspaceTrust(snapshot, '/work/project'),
    ).toMatchObject({
      state: 'trusted',
      targetTrusted: true,
      source: 'file',
    });
  });

  it('falls back to system defaults for folder trust', async () => {
    installFiles({
      '/config/user.json': '{}',
      '/config/system.json': '{}',
      '/config/system-defaults.json': JSON.stringify({
        security: { folderTrust: { enabled: true } },
      }),
      '/config/trusted.json': JSON.stringify({
        '/work': TrustLevel.TRUST_FOLDER,
      }),
    });

    const snapshot = await readDaemonTrustPolicySnapshot();
    expect(snapshot.folderTrustEnabled).toBe(true);
    expect(
      evaluateDaemonWorkspaceTrust(snapshot, '/work/project'),
    ).toMatchObject({
      state: 'trusted',
      targetTrusted: true,
      source: 'file',
    });
    expect(evaluateDaemonWorkspaceTrust(snapshot, '/outside')).toMatchObject({
      state: 'unknown',
      targetTrusted: false,
      source: 'none',
    });
  });

  // 【補足】旧形式の設定（トップレベルの folderTrust: true）も、新形式へ移行してから評価されることを確認する。
  it('migrates legacy folder trust settings before evaluation', async () => {
    installFiles({
      '/config/user.json': JSON.stringify({ folderTrust: true }),
      '/config/system.json': '{}',
      '/config/trusted.json': JSON.stringify({
        '/work': TrustLevel.TRUST_FOLDER,
      }),
    });

    const snapshot = await readDaemonTrustPolicySnapshot();
    expect(snapshot.folderTrustEnabled).toBe(true);
    expect(
      evaluateDaemonWorkspaceTrust(snapshot, '/work/project'),
    ).toMatchObject({
      state: 'trusted',
      targetTrusted: true,
      source: 'file',
    });
  });

  // 【補足】ここから 3 件は、ファイルの書き換え途中（一瞬だけ存在しない状態）に読んだ場合の競合対策。
  // - lstat で 1 回目だけ ENOENT → もう一度確認して正しく読めること（呼び出し 2 回）
  // - lstat と readFile の間でファイルが消えた → 再試行して読めること
  // - ずっと読めない → エラーではなく「空の規則」として扱う
  // getMockImplementation() で installFiles が設定した本来の実装を取り出し、2 回目以降はそちらに委ねている。
  it('confirms a missing trusted-folders file before treating it as empty', async () => {
    const files = {
      '/config/user.json': JSON.stringify({
        security: { folderTrust: { enabled: true } },
      }),
      '/config/system.json': '{}',
      '/config/trusted.json': JSON.stringify({
        '/work': TrustLevel.TRUST_FOLDER,
      }),
    };
    installFiles(files);
    const lstat = mockedFs.lstat.getMockImplementation();
    let firstTrustedFoldersRead = true;
    mockedFs.lstat.mockImplementation(async (filePath) => {
      if (
        String(filePath) === '/config/trusted.json' &&
        firstTrustedFoldersRead
      ) {
        firstTrustedFoldersRead = false;
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      }
      return lstat!(filePath);
    });

    const snapshot = await readDaemonTrustPolicySnapshot();

    expect(snapshot.trustedFolders).toEqual({
      '/work': TrustLevel.TRUST_FOLDER,
    });
    expect(
      mockedFs.lstat.mock.calls.filter(
        ([filePath]) => String(filePath) === '/config/trusted.json',
      ),
    ).toHaveLength(2);
  });

  it('retries when trusted folders disappear between stat and read', async () => {
    const files: Record<string, string> = {
      '/config/user.json': JSON.stringify({
        security: { folderTrust: { enabled: true } },
      }),
      '/config/system.json': '{}',
      '/config/trusted.json': JSON.stringify({
        '/work': TrustLevel.TRUST_FOLDER,
      }),
    };
    installFiles(files);
    let firstTrustedFoldersRead = true;
    mockedFs.readFile.mockImplementation(async (filePath) => {
      if (
        String(filePath) === '/config/trusted.json' &&
        firstTrustedFoldersRead
      ) {
        firstTrustedFoldersRead = false;
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      }
      return files[String(filePath)] ?? '';
    });

    const snapshot = await readDaemonTrustPolicySnapshot();

    expect(snapshot.trustedFolders).toEqual({
      '/work': TrustLevel.TRUST_FOLDER,
    });
    expect(
      mockedFs.readFile.mock.calls.filter(
        ([filePath]) => String(filePath) === '/config/trusted.json',
      ),
    ).toHaveLength(2);
  });

  it('treats a persistently missing trusted-folders read as empty, not an error', async () => {
    const files: Record<string, string> = {
      '/config/user.json': JSON.stringify({
        security: { folderTrust: { enabled: true } },
      }),
      '/config/system.json': '{}',
      '/config/trusted.json': JSON.stringify({
        '/work': TrustLevel.TRUST_FOLDER,
      }),
    };
    installFiles(files);
    mockedFs.readFile.mockImplementation(async (filePath) => {
      if (String(filePath) === '/config/trusted.json') {
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      }
      return files[String(filePath)] ?? '';
    });

    const snapshot = await readDaemonTrustPolicySnapshot();

    expect(snapshot.trustedFolders).toEqual({});
    expect(snapshot.trustedFoldersError).toBeUndefined();
  });

  // 【補足】設定ファイルが壊れている、または値の型が不正（'true' という文字列）な場合は、
  // 信頼済みとはみなさず state: 'error' と trust_policy_invalid を返す（フェイルクローズ）。
  it('fails closed when system defaults are malformed', async () => {
    installFiles({
      '/config/user.json': '{}',
      '/config/system.json': '{}',
      '/config/system-defaults.json': '{bad',
      '/config/trusted.json': '{}',
    });

    const decision = evaluateDaemonWorkspaceTrust(
      await readDaemonTrustPolicySnapshot(),
      '/work',
    );
    expect(decision.state).toBe('error');
    expect(decision.targetTrusted).toBe(false);
    expect(decision.error?.code).toBe('trust_policy_invalid');
  });

  it('fails closed when folder trust settings have an invalid type', async () => {
    installFiles({
      '/config/user.json': JSON.stringify({
        security: { folderTrust: { enabled: 'true' } },
      }),
      '/config/system.json': '{}',
      '/config/trusted.json': '{}',
    });

    const decision = evaluateDaemonWorkspaceTrust(
      await readDaemonTrustPolicySnapshot(),
      '/work',
    );

    expect(decision).toMatchObject({
      state: 'error',
      targetTrusted: false,
      error: { code: 'trust_policy_invalid', path: '/config/user.json' },
    });
  });

  // 【補足】trustedFolders.json の相対パスの規則は、デーモンの作業ディレクトリ（process.cwd()）を基準に解決される。
  it('resolves relative trusted-folder rules from the daemon working directory', async () => {
    installFiles({
      '/config/user.json': JSON.stringify({
        security: { folderTrust: { enabled: true } },
      }),
      '/config/system.json': '{}',
      '/config/trusted.json': JSON.stringify({
        './relative-workspace': TrustLevel.TRUST_FOLDER,
      }),
    });

    const decision = evaluateDaemonWorkspaceTrust(
      await readDaemonTrustPolicySnapshot(),
      `${process.cwd()}/relative-workspace/project`,
    );

    expect(decision).toMatchObject({
      state: 'trusted',
      targetTrusted: true,
      source: 'file',
    });
  });

  // 【補足】どの規則にも当たらないワークスペースは state: 'unknown' だが、運用上は未信頼（targetTrusted: false）として扱う。
  it('maps an unknown workspace to operationally untrusted', async () => {
    installFiles({
      '/config/user.json': JSON.stringify({
        security: { folderTrust: { enabled: true } },
      }),
      '/config/system.json': '{}',
      '/config/trusted.json': '{}',
    });

    const decision = evaluateDaemonWorkspaceTrust(
      await readDaemonTrustPolicySnapshot(),
      '/work/unknown',
    );
    expect(decision).toMatchObject({
      state: 'unknown',
      targetTrusted: false,
      source: 'none',
    });
  });

  // 【補足】/projects は信頼でも /projects/evil は不信頼。その配下のワークスペースには、より具体的な（パスが長い）規則が適用される。
  it('uses the most-specific trust rule for descendant workspaces', async () => {
    installFiles({
      '/config/user.json': JSON.stringify({
        security: { folderTrust: { enabled: true } },
      }),
      '/config/trusted.json': JSON.stringify({
        '/projects': TrustLevel.TRUST_FOLDER,
        '/projects/evil': TrustLevel.DO_NOT_TRUST,
      }),
    });

    const snapshot = await readDaemonTrustPolicySnapshot();

    expect(
      evaluateDaemonWorkspaceTrust(snapshot, '/projects/evil/packages/foo'),
    ).toMatchObject({
      state: 'untrusted',
      targetTrusted: false,
      source: 'file',
      explicitTrustLevel: TrustLevel.DO_NOT_TRUST,
    });
  });

  // 【補足】trustedFolders.json が壊れている場合、ファイルの規則で判定する必要があるならエラー。
  // ただし次のテストのようにフォルダー信頼自体が無効なら、そのエラーは無視してよい。
  it('fails closed for malformed trusted folders when file trust is needed', async () => {
    installFiles({
      '/config/user.json': JSON.stringify({
        security: { folderTrust: { enabled: true } },
      }),
      '/config/system.json': '{}',
      '/config/trusted.json': '{bad',
    });

    const decision = evaluateDaemonWorkspaceTrust(
      await readDaemonTrustPolicySnapshot(),
      '/work',
    );
    expect(decision.state).toBe('error');
    expect(decision.targetTrusted).toBe(false);
    expect(decision.error?.code).toBe('trust_policy_invalid');
  });

  it('ignores a trusted-folders error when folder trust is disabled', async () => {
    installFiles({
      '/config/user.json': '{}',
      '/config/system.json': '{}',
      '/config/trusted.json': '{bad',
    });

    expect(
      evaluateDaemonWorkspaceTrust(
        await readDaemonTrustPolicySnapshot(),
        '/work',
      ),
    ).toMatchObject({
      state: 'trusted',
      targetTrusted: true,
      source: 'disabled',
    });
  });

  // 【補足】起動ワークスペース（process.cwd()）について IDE が信頼済みと判断していれば、
  // trustedFolders.json が壊れていても IDE の判断で信頼済みと決まる（source: 'ide'）。
  it('lets IDE trust resolve the primary before a trusted-folders error', async () => {
    installFiles({
      '/config/user.json': JSON.stringify({
        security: { folderTrust: { enabled: true } },
      }),
      '/config/system.json': '{}',
      '/config/trusted.json': '{bad',
    });
    ideContextStore.set({ workspaceState: { isTrusted: true } });

    expect(
      evaluateDaemonWorkspaceTrust(
        await readDaemonTrustPolicySnapshot(),
        process.cwd(),
      ),
    ).toMatchObject({ state: 'trusted', source: 'ide' });
  });
});
