/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ideContextStore } from '@qwen-code/qwen-code-core/ide/ideContext.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  listSavedWorkflows,
  resolveSavedWorkflowScript,
} from '@qwen-code/qwen-code-core/agents/runtime/workflow-saved.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import {
  createLocalWorkflowAncestorTrustProvider,
  loadTrustedFolders,
  loadTrustedFoldersFresh,
  resetTrustedFoldersForTesting,
  TrustLevel,
} from './trustedFolders.js';
import {
  getOperatorTrustSettings,
  LoadedSettings,
  type Settings,
} from './settings.js';
import { isWorkflowAncestorDirectorySafe } from './workflow-ancestor-directory-safety.js';

// 【補足】このファイルの役割: createLocalWorkflowAncestorTrustProvider()（trustedFolders.ts）の結合テスト。
// 保存済みワークフロー（.qwen/workflows/*.js）は作業ディレクトリ（target）の祖先ディレクトリからも探索されるが、
// 祖先のスクリプトを無条件に読むと、信頼していない上位ディレクトリのコードを実行してしまう恐れがある。
// このプロバイダーは祖先ディレクトリの配列を受け取り、それぞれ読み込んでよいかを boolean 配列で返す
// （core の agents/runtime/workflow-saved.ts の listSavedWorkflows / resolveSavedWorkflowScript から呼ばれる）。
// 判定の流れ:
//   1. フォルダ信頼機能が無効 → ディレクトリの安全性（world-writable でないか）だけで判定
//   2. IDE がワークスペースを未信頼と報告 → すべて拒否（IDE の信頼は「拒否」方向にだけ効く）
//   3. trustedFolders.json を毎回読み直し、不正・欠落・読み取り失敗ならすべて拒否（古いキャッシュは使わない）
//   4. target 自体が信頼されていなければすべて拒否、信頼されていれば各祖先を個別に判定
// テスト名の H02 / H03 / R1-xx は、設計・レビュー時の要件や指摘の番号と思われる【推測】。
// 実際の一時ディレクトリに trustedFolders.json を書き、QWEN_CODE_TRUSTED_FOLDERS_PATH でそれを読ませている。

describe('local workflow ancestor trust', () => {
  let directory: string;
  let rulesPath: string;
  let repo: string;
  let packages: string;
  let target: string;

  const enabled: Settings = { security: { folderTrust: { enabled: true } } };

  function writeRules(rules: Record<string, unknown>): void {
    writeFileSync(rulesPath, JSON.stringify(rules));
  }

  beforeEach(() => {
    directory = realpathSync(
      mkdtempSync(path.join(tmpdir(), 'qwen-workflow-trust-')),
    );
    rulesPath = path.join(directory, 'trustedFolders.json');
    repo = path.join(directory, 'repo');
    packages = path.join(repo, 'packages');
    target = path.join(packages, 'app');
    mkdirSync(target, { recursive: true });
    vi.stubEnv('QWEN_CODE_TRUSTED_FOLDERS_PATH', rulesPath);
    vi.spyOn(ideContextStore, 'get').mockReturnValue(undefined);
    resetTrustedFoldersForTesting();
  });

  afterEach(() => {
    resetTrustedFoldersForTesting();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(directory, { recursive: true, force: true });
  });

  // 【補足】子ディレクトリ（target）を信頼しても、親（packages, repo）まで信頼したことにはならない。
  // provider の戻り値は引数の祖先配列と同じ順序の boolean 配列。
  it('H02 does not turn a trusted child into an ancestor grant', async () => {
    writeRules({ [target]: TrustLevel.TRUST_FOLDER });
    const provider = createLocalWorkflowAncestorTrustProvider(enabled);
    await expect(provider([packages, repo], target)).resolves.toEqual([
      false,
      false,
    ]);
  });

  it('H02 follows existing trust precedence and TRUST_PARENT semantics', async () => {
    writeRules({
      [target]: TrustLevel.TRUST_FOLDER,
      [repo]: TrustLevel.TRUST_FOLDER,
      [packages]: TrustLevel.DO_NOT_TRUST,
    });
    const provider = createLocalWorkflowAncestorTrustProvider(enabled);
    await expect(provider([packages, repo], target)).resolves.toEqual([
      false,
      true,
    ]);
    writeRules({ [target]: TrustLevel.TRUST_PARENT });
    await expect(provider([packages, repo], target)).resolves.toEqual([
      true,
      false,
    ]);
  });

  it('H03 permits local ancestors when folder trust is disabled', async () => {
    const provider = createLocalWorkflowAncestorTrustProvider({});
    await expect(provider([packages, repo], target)).resolves.toEqual([
      true,
      true,
    ]);
  });

  it
    .skipIf(process.platform === 'win32')
    .each(['ancestor', 'qwen', 'workflows'] as const)(
    // 【補足】攻撃シナリオの再現: リポジトリ境界（.git）を偽装し、誰でも書き込めるディレクトリに evil.js を置く。
    // world-writable（0o1777: スティッキービット付き全員書き込み可）な間はワークフローとして見つからず読み込みも失敗し、
    // 権限を 0o775 に戻すと読み込めることで、拒否の原因がディレクトリ権限であることを確かめている。
    'R1-30 rejects a forged Git boundary with world-writable %s',
    async (component) => {
      const workflowDirectory = path.join(repo, '.qwen', 'workflows');
      mkdirSync(workflowDirectory, { recursive: true });
      writeFileSync(path.join(repo, '.git'), 'gitdir: /attacker/forged');
      writeFileSync(
        path.join(workflowDirectory, 'evil.js'),
        "return 'ATTACKER_SCRIPT_BODY';",
      );
      const unsafe =
        component === 'ancestor'
          ? repo
          : component === 'qwen'
            ? path.dirname(workflowDirectory)
            : workflowDirectory;
      chmodSync(unsafe, 0o1777);
      const userWorkflows = vi
        .spyOn(Storage, 'getUserWorkflowsDir')
        .mockReturnValue(path.join(directory, 'user'));
      const provider = createLocalWorkflowAncestorTrustProvider({});
      const config = {
        getTargetDir: () => target,
        getWorkflowAncestorTrustProvider: () => provider,
        storage: {
          getGeneratedWorkflowsDir: () => path.join(directory, 'generated'),
        },
      } as unknown as Config;
      try {
        await expect(listSavedWorkflows(config)).resolves.toEqual([]);
        await expect(
          resolveSavedWorkflowScript('evil', config),
        ).rejects.toThrow();
        chmodSync(unsafe, 0o775);
        await expect(
          resolveSavedWorkflowScript('evil', config),
        ).resolves.toMatchObject({ script: "return 'ATTACKER_SCRIPT_BODY';" });
      } finally {
        userWorkflows.mockRestore();
        chmodSync(unsafe, 0o755);
      }
    },
  );

  it('R1-24 denies ancestors when the current target has an explicit distrust rule', async () => {
    writeRules({
      [repo]: TrustLevel.TRUST_FOLDER,
      [target]: TrustLevel.DO_NOT_TRUST,
    });
    const provider = createLocalWorkflowAncestorTrustProvider(enabled);
    await expect(provider([packages, repo], target)).resolves.toEqual([
      false,
      false,
    ]);
  });

  // 【補足】フォルダ信頼機能の有効/無効はワークスペース（リポジトリ側）の設定では変えられず、運用者（ユーザー/システム）
  // スコープの値に従うことの確認。リポジトリが自分で信頼チェックを無効化できると防御が無意味になるため。
  // LoadedSettings のコンストラクター引数は順に system / systemDefaults / user / workspace の各設定ファイル、isTrusted、移行済みスコープ。
  it.each([false, true])(
    'R1-22 uses operator trust when workspace declares enabled=%s',
    async (workspaceEnabled) => {
      const file = (settings: Settings) => ({
        settings,
        originalSettings: settings,
        path: 'fixture',
      });
      const operatorEnabled = !workspaceEnabled;
      const loaded = new LoadedSettings(
        file({}),
        file({}),
        file({ security: { folderTrust: { enabled: operatorEnabled } } }),
        file({ security: { folderTrust: { enabled: workspaceEnabled } } }),
        true,
        new Set(),
      );
      // The workspace value is restricted, so the operator's flag survives
      // the merge and the ancestor provider must follow it, not the repo's.
      //
      // 日本語
      // ワークスペースの値は制限対象なので、運用者のフラグがマージ後も残る。
      // 祖先ディレクトリのプロバイダーはリポジトリ側の値ではなく、このフラグに従う。
      expect(loaded.merged.security?.folderTrust?.enabled).toBe(
        operatorEnabled,
      );
      writeRules({
        [repo]: TrustLevel.TRUST_FOLDER,
        [target]: TrustLevel.DO_NOT_TRUST,
      });
      const provider = createLocalWorkflowAncestorTrustProvider(
        getOperatorTrustSettings(loaded),
      );
      // With the operator's feature on, the target's DO_NOT_TRUST rule denies
      // every ancestor. With it off, the provider falls back to directory
      // safety and never consults the rules — the repo's flag changes neither.
      //
      // 日本語
      // 運用者が機能を有効にしていると、対象の DO_NOT_TRUST ルールが
      // すべての祖先ディレクトリを拒否する。機能が無効なら、プロバイダーは
      // ディレクトリ自体の安全性を使い、ルールを参照しない。リポジトリのフラグはどちらにも影響しない。
      await expect(provider([packages, repo], target)).resolves.toEqual(
        operatorEnabled
          ? [false, false]
          : [packages, repo].map(isWorkflowAncestorDirectorySafe),
      );
    },
  );

  it('R1-25 discards valid grants when a fresh snapshot has an invalid rule', () => {
    writeRules({
      [repo]: TrustLevel.TRUST_FOLDER,
      [packages]: 'UNKNOWN_VALUE',
    });
    const fresh = loadTrustedFoldersFresh();
    expect(fresh.errors).not.toHaveLength(0);
    expect(fresh.user.config).toEqual({});
    expect(fresh.isPathTrusted(repo)).not.toBe(true);
  });

  // 【補足】外部で trustedFolders.json が書き換えられた（信頼の取り消し・復元）場合、プロバイダーは毎回読み直して即座に
  // 反映する。一方、通常の loadTrustedFolders() のキャッシュ（同一オブジェクト）は変えずに残す。
  it('H02 re-reads external revocation and restoration without resetting the cached API', async () => {
    writeRules({ [repo]: TrustLevel.TRUST_FOLDER });
    const cached = loadTrustedFolders();
    const provider = createLocalWorkflowAncestorTrustProvider(enabled);
    await expect(provider([packages, repo], target)).resolves.toEqual([
      true,
      true,
    ]);
    writeRules({ [repo]: TrustLevel.DO_NOT_TRUST });
    await expect(provider([packages, repo], target)).resolves.toEqual([
      false,
      false,
    ]);
    expect(loadTrustedFolders()).toBe(cached);
    expect(cached.isPathTrusted(repo)).toBe(true);
    writeRules({ [repo]: TrustLevel.TRUST_FOLDER });
    await expect(provider([packages, repo], target)).resolves.toEqual([
      true,
      true,
    ]);
  });

  it('H02 accepts the existing JSONC rule format', async () => {
    writeFileSync(
      rulesPath,
      `{// persisted comment\n${JSON.stringify(repo)}: "TRUST_FOLDER",\n}`,
    );
    const fresh = loadTrustedFoldersFresh();
    expect(fresh.errors).toEqual([]);
    expect(fresh.isPathTrusted(repo)).toBe(true);
  });

  it.each(['missing', 'malformed', 'non-object', 'invalid-enum'])(
    'H02 denies the entire snapshot when rules are %s',
    async (state) => {
      if (state === 'malformed') writeFileSync(rulesPath, '{ broken');
      if (state === 'non-object') writeFileSync(rulesPath, '[]');
      if (state === 'invalid-enum') {
        writeRules({
          [repo]: TrustLevel.TRUST_FOLDER,
          [packages]: 'UNKNOWN_VALUE',
        });
      }
      const provider = createLocalWorkflowAncestorTrustProvider(enabled);
      await expect(provider([packages, repo], target)).resolves.toEqual([
        false,
        false,
      ]);
    },
  );

  it('H02 denies a read failure instead of using an older snapshot', async () => {
    writeRules({ [repo]: TrustLevel.TRUST_FOLDER });
    const provider = createLocalWorkflowAncestorTrustProvider(enabled);
    await expect(provider([packages, repo], target)).resolves.toEqual([
      true,
      true,
    ]);
    rmSync(rulesPath);
    vi.stubEnv('QWEN_CODE_TRUSTED_FOLDERS_PATH', directory);
    await expect(provider([packages, repo], target)).resolves.toEqual([
      false,
      false,
    ]);
  });

  // 【補足】IDE（VS Code 拡張など）から届くワークスペースの信頼状態は、未信頼なら拒否に使うが、信頼済みでも
  // trustedFolders.json の判定を上書きして許可することはない（deny-only）。フォルダ信頼機能が無効ならそもそも参照しない。
  it('H02 treats IDE trust as deny-only while folder trust is enabled', async () => {
    writeRules({ [repo]: TrustLevel.TRUST_FOLDER });
    const provider = createLocalWorkflowAncestorTrustProvider(enabled);
    vi.mocked(ideContextStore.get).mockReturnValue({
      workspaceState: { isTrusted: false },
    });
    await expect(provider([packages, repo], target)).resolves.toEqual([
      false,
      false,
    ]);
    vi.mocked(ideContextStore.get).mockReturnValue({
      workspaceState: { isTrusted: true },
    });
    writeRules({ [target]: TrustLevel.TRUST_FOLDER });
    await expect(provider([packages, repo], target)).resolves.toEqual([
      false,
      false,
    ]);
    await expect(
      createLocalWorkflowAncestorTrustProvider({})([packages, repo], target),
    ).resolves.toEqual([true, true]);
  });
});
