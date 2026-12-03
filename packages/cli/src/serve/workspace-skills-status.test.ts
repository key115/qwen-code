/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: workspace-skills-status.ts の createWorkspaceSkillsStatusProvider
// （ACP 子プロセスを使わず、デーモン内でワークスペースのスキル一覧と状態を列挙するプロバイダー）の単体テスト。
// 主な検証観点:
// - snapshot(): 有効なスキルの本文込みカタログ（外部 API 向け）と、通常呼び出しの状態一覧の違い
// - settings.json の skills.disabled / defaultDisabled / enabled / disabledLevels による無効化判定と理由
//   （hard / default / level / extension）、上位スコープによるロック（lockedScope）
// - safe mode / 未信頼ワークスペースでの設定・拡張機能の扱い、.env を読み込まないこと
// - 列挙失敗時の fail closed（initialized: false + errors）、キャッシュと invalidate
// 呼び出し元: workspace-service/index.ts（ACP 子が居ないときのフォールバック）、server.ts（設定画面）。
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

// 【補足】stderr 出力をモックに差し替え、非致命的なエラーがログに出たかを検証できるようにする。
// vi.hoisted でファクトリより先に評価される値を作っている。
const mockWriteStderrLine = vi.hoisted(() => vi.fn());
vi.mock('../utils/stdioHelpers.js', () => ({
  writeStderrLine: mockWriteStderrLine,
}));

import {
  ExtensionManager,
  ExtensionStore,
  SkillManager,
} from '@qwen-code/qwen-code-core';
import {
  ENV_CORRUPTED_PATH,
  ENV_WAS_RECOVERED,
  getUserSettingsPath,
} from '../config/settings.js';
import { createWorkspaceSkillsStatusProvider } from './workspace-skills-status.js';
import { arePermissionBitsEnforced } from '../test-utils/permission-bits.js';

// 【補足】各テストごとに一時ディレクトリを QWEN_HOME にして、実ユーザーのホーム設定や
// ユーザーレベルのスキルを読まないよう隔離する。
describe('createWorkspaceSkillsStatusProvider', () => {
  let qwenHome: string;
  beforeEach(async () => {
    qwenHome = await fsp.mkdtemp(path.join(os.tmpdir(), 'qwen-catalog-home-'));
    vi.stubEnv('QWEN_HOME', qwenHome);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await fsp.rm(qwenHome, { recursive: true, force: true });
    vi.restoreAllMocks();
    mockWriteStderrLine.mockClear();
  });

  // 【補足】snapshot() は有効なスキルだけを本文（body）付きで返し、起動ポリシー
  // （disable-model-invocation → model_invocable: false、user-invocable: false → user_invocable: false）を
  // 反映することを検証する。さらに:
  // - 通常呼び出し provider(cwd) の結果には本文を含めない（BODY_ が出ない）
  // - settings.json の変更は snapshot() の次回呼び出しで即反映される（キャッシュを使わない）
  // - 検出エラーがあれば「完全に検出できない」として失敗し、未信頼ワークスペースでは拒否する
  it('exports only enabled instructions with invocation policy and fresh configuration', async () => {
    const workspace = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-skills-export-'),
    );
    try {
      for (const [name, flags] of [
        ['enabled', 'disable-model-invocation: true'],
        ['disabled', ''],
        ['hidden', 'user-invocable: false'],
      ]) {
        const directory = path.join(workspace, '.qwen', 'skills', name!);
        await fsp.mkdir(directory, { recursive: true });
        await fsp.writeFile(
          path.join(directory, 'SKILL.md'),
          `---\nname: ${name}\ndescription: Test ${name}\n${flags}\n---\nBODY_${name}`,
        );
      }
      const settings = path.join(workspace, '.qwen', 'settings.json');
      await fsp.writeFile(
        settings,
        JSON.stringify({
          skills: {
            disabledLevels: ['user', 'bundled'],
            disabled: ['disabled'],
          },
        }),
      );
      const provider = createWorkspaceSkillsStatusProvider();
      const snapshot = await provider.snapshot(workspace);
      expect(snapshot).toEqual({
        workspaceCwd: workspace,
        skills: [
          {
            name: 'enabled',
            description: 'Test enabled',
            body: 'BODY_enabled',
            model_invocable: false,
          },
          {
            name: 'hidden',
            description: 'Test hidden',
            body: 'BODY_hidden',
            user_invocable: false,
          },
        ],
      });
      expect(JSON.stringify(await provider(workspace))).not.toContain('BODY_');
      await fsp.writeFile(
        settings,
        JSON.stringify({
          skills: {
            disabledLevels: ['user', 'bundled'],
            disabled: ['enabled'],
          },
        }),
      );
      expect(
        (await provider.snapshot(workspace)).skills.map((skill) => skill.name),
      ).toEqual(['disabled', 'hidden']);
      vi.spyOn(SkillManager.prototype, 'hasDiscoveryErrors').mockReturnValue(
        true,
      );
      await expect(provider.snapshot(workspace)).rejects.toThrow(
        'completely discovered',
      );
      await expect(
        createWorkspaceSkillsStatusProvider({
          workspaceTrusted: false,
        }).snapshot(workspace),
      ).rejects.toThrow('trusted');
    } finally {
      await fsp.rm(workspace, { recursive: true, force: true });
    }
  });

  // 【補足】ACP 子プロセスが無くても、同梱（bundled）スキル /review を列挙でき、
  // スラッシュコマンド補完に必要な modelInvocable と argumentHint を持つことを検証する。
  it('enumerates bundled skills (including /review) without an ACP child', async () => {
    const provider = createWorkspaceSkillsStatusProvider();

    const status = await provider(process.cwd());

    expect(status.initialized).toBe(true);
    const review = status.skills.find((skill) => skill.name === 'review');
    expect(review).toBeDefined();
    expect(review?.kind).toBe('skill');
    expect(review?.level).toBe('bundled');
    // Skill-tool listing exposes the model-invocable flag; bundled /review is
    // invocable, and the argument hint drives the slash-command autocomplete.
    // （日本語訳）Skill ツール一覧はモデル起動可否のフラグを公開する。同梱の /review は起動可能で、
    // 引数ヒント（argumentHint）がスラッシュコマンドの自動補完を駆動する。
    expect(review?.modelInvocable).toBe(true);
    expect(review?.argumentHint).toBeTruthy();
  });

  // 【補足】結果の workspaceCwd が問い合わせたパスそのものであること。
  it('reports the queried workspace path', async () => {
    const provider = createWorkspaceSkillsStatusProvider();

    const status = await provider('/some/workspace');

    expect(status.workspaceCwd).toBe('/some/workspace');
  });

  // 【補足】スキル列挙時にワークスペースの .env を読み込んで process.env を汚染しないこと
  // （未信頼のリポジトリが環境変数を注入するのを防ぐ）。
  it('does not load workspace environment while enumerating Skills', async () => {
    const workspace = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-skills-env-'),
    );
    const key = 'QWEN_SKILLS_STATUS_ENV_TEST';
    await fsp.writeFile(path.join(workspace, '.env'), `${key}=leaked\n`);
    delete process.env[key];

    await createWorkspaceSkillsStatusProvider()(workspace);

    expect(process.env[key]).toBeUndefined();
  });

  // 【補足】列挙（listSkills）が失敗した場合、例外にせず initialized: false + errors を返し、
  // stderr に 1 回ログを出すことを検証する。
  it('returns a non-initialized error status (and logs) when enumeration fails', async () => {
    vi.spyOn(SkillManager.prototype, 'listSkills').mockRejectedValueOnce(
      new Error('boom'),
    );
    const provider = createWorkspaceSkillsStatusProvider();

    const status = await provider('/ws');

    expect(status.initialized).toBe(false);
    expect(status.skills).toEqual([]);
    expect(status.workspaceCwd).toBe('/ws');
    expect(status.errors).toEqual([
      { kind: 'skills', status: 'error', error: 'boom' },
    ]);
    // Non-fatal failures are logged to the daemon's stderr.
    // （日本語訳）致命的でない失敗はデーモンの stderr に記録される。
    expect(mockWriteStderrLine).toHaveBeenCalledTimes(1);
    expect(mockWriteStderrLine.mock.calls[0][0]).toContain('boom');
  });

  // 【補足】設定されたスキルディレクトリが読めない（ここではディレクトリでなくファイル）場合、
  // 空の一覧を「正常」と偽らずに initialized: false + エラーにする（fail closed）ことを検証する。
  it('fails closed when a configured Skills directory cannot be read', async () => {
    const workspace = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-skills-unreadable-'),
    );
    const notDirectory = path.join(workspace, 'not-a-directory');
    await fsp.writeFile(notDirectory, 'x');
    vi.spyOn(SkillManager.prototype, 'getSkillsBaseDirs').mockReturnValueOnce([
      notDirectory,
    ]);

    const status = await createWorkspaceSkillsStatusProvider()(workspace);

    expect(status.initialized).toBe(false);
    expect(status.skills).toEqual([]);
    expect(status.errors?.[0]?.status).toBe('error');
    await fsp.rm(workspace, { recursive: true, force: true });
  });

  // 【補足】defaultDisabled（既定で無効）に入っていても、enabled に明示されたスキルは有効になること
  // （名前の大文字小文字は無視: 'ENABLED'）、既定無効のものは disabledReason: 'default' になることを検証する。
  // listSkills はスパイで固定の一覧を返させている。
  it('marks skills disabled in workspace settings', async () => {
    vi.spyOn(SkillManager.prototype, 'listSkills').mockResolvedValueOnce([
      {
        name: 'enabled',
        description: 'Enabled skill',
        body: 'Visible',
        filePath: '/skills/enabled/SKILL.md',
        level: 'project',
      },
      {
        name: 'disabled',
        description: 'Disabled skill',
        body: 'Hidden',
        filePath: '/skills/disabled/SKILL.md',
        level: 'project',
      },
    ]);
    const workspace = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-skills-disabled-'),
    );
    await fsp.mkdir(path.join(workspace, '.qwen'), { recursive: true });
    await fsp.writeFile(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({
        skills: {
          defaultDisabled: ['disabled', 'enabled'],
          enabled: ['ENABLED'],
        },
      }),
    );
    const provider = createWorkspaceSkillsStatusProvider();

    const status = await provider(workspace);

    expect(status.skills).toMatchObject([
      {
        name: 'disabled',
        status: 'disabled',
        disabledReason: 'default',
        installedPath: '/skills/disabled/SKILL.md',
      },
      {
        name: 'enabled',
        status: 'ok',
        installedPath: '/skills/enabled/SKILL.md',
      },
    ]);
  });

  // 【補足】skills.disabled（明示的な無効化）は disabledReason: 'hard' になることを検証する。
  it('marks hard-disabled skills with a hard disable reason', async () => {
    vi.spyOn(SkillManager.prototype, 'listSkills').mockResolvedValueOnce([
      {
        name: 'enabled',
        description: 'Enabled skill',
        body: 'Visible',
        filePath: '/skills/enabled/SKILL.md',
        level: 'project',
      },
      {
        name: 'disabled',
        description: 'Disabled skill',
        body: 'Hidden',
        filePath: '/skills/disabled/SKILL.md',
        level: 'project',
      },
    ]);
    const workspace = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-skills-hard-disabled-'),
    );
    await fsp.mkdir(path.join(workspace, '.qwen'), { recursive: true });
    await fsp.writeFile(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({
        skills: {
          disabled: ['disabled'],
        },
      }),
    );
    const provider = createWorkspaceSkillsStatusProvider();

    const status = await provider(workspace);

    expect(status.skills).toMatchObject([
      {
        name: 'disabled',
        status: 'disabled',
        disabledReason: 'hard',
        installedPath: '/skills/disabled/SKILL.md',
      },
      {
        name: 'enabled',
        status: 'ok',
        installedPath: '/skills/enabled/SKILL.md',
      },
    ]);
    // A workspace-scope hard disable is not locked by a higher scope.
    // （日本語訳）ワークスペーススコープでの hard 無効化は、上位スコープによってロックされていない。
    // 【補足】lockedScope は「より上位の設定（例: システム設定）で無効化されているため UI から変更できない」ことを示す【推測】。
    const hardDisabled = status.skills.find((s) => s.name === 'disabled');
    expect(hardDisabled?.lockedScope).toBeUndefined();
  });

  // 【補足】safe mode でも無効化設定を解決し、状態表示が実際の実行時の挙動と一致することを検証する。
  it('resolves disablements in safe mode (status matches execution)', async () => {
    vi.spyOn(SkillManager.prototype, 'listSkills').mockResolvedValueOnce([
      {
        name: 'available',
        description: 'Available skill',
        body: 'Visible',
        filePath: '/skills/available/SKILL.md',
        level: 'bundled',
      },
      {
        name: 'blocked',
        description: 'Blocked skill',
        body: 'Hidden',
        filePath: '/skills/blocked/SKILL.md',
        level: 'bundled',
      },
    ]);
    const workspace = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-skills-safe-mode-'),
    );
    await fsp.mkdir(path.join(workspace, '.qwen'), { recursive: true });
    await fsp.writeFile(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({
        skills: {
          disabled: ['blocked'],
        },
      }),
    );
    const saved = process.env['QWEN_CODE_SAFE_MODE'];
    process.env['QWEN_CODE_SAFE_MODE'] = '1';
    try {
      const provider = createWorkspaceSkillsStatusProvider();

      const status = await provider(workspace);

      expect(status.skills).toMatchObject([
        { name: 'available', status: 'ok' },
        { name: 'blocked', status: 'disabled', disabledReason: 'hard' },
      ]);
    } finally {
      if (saved === undefined) {
        delete process.env['QWEN_CODE_SAFE_MODE'];
      } else {
        process.env['QWEN_CODE_SAFE_MODE'] = saved;
      }
    }
  });

  // 【補足】未信頼ワークスペースでは、ワークスペースの settings.json の無効化指定を読まない
  // （未信頼リポジトリの設定ファイルを効かせない）ため、status が 'ok' のままになることを検証する。
  it('does not read workspace-level disabled skills when untrusted', async () => {
    vi.spyOn(SkillManager.prototype, 'listSkills').mockResolvedValueOnce([
      {
        name: 'project-skill',
        description: 'Project skill',
        body: 'Visible only when trusted',
        filePath: '/skills/project-skill/SKILL.md',
        level: 'project',
      },
    ]);
    const workspace = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-skills-untrusted-'),
    );
    await fsp.mkdir(path.join(workspace, '.qwen'), { recursive: true });
    await fsp.writeFile(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({ skills: { disabled: ['project-skill'] } }),
    );
    const provider = createWorkspaceSkillsStatusProvider({
      workspaceTrusted: false,
    });

    const status = await provider(workspace);

    expect(status.skills[0]).toMatchObject({
      name: 'project-skill',
      status: 'ok',
    });
    await fsp.rm(workspace, { recursive: true, force: true });
  });

  // 【補足】includeUntrustedSkills: true なら、未信頼でもワークスペースのスキルマニフェストを
  // 不活性なデータとして一覧に含められる（設定は信頼しない）ことを検証する。
  it('can inventory inert workspace Skill manifests without trusting settings', async () => {
    const workspace = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-skills-untrusted-config-'),
    );
    const skillDir = path.join(workspace, '.qwen', 'skills', 'local-skill');
    await fsp.mkdir(skillDir, { recursive: true });
    await fsp.writeFile(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: local-skill\ndescription: Local Skill\n---\nInstructions',
    );
    const provider = createWorkspaceSkillsStatusProvider({
      workspaceTrusted: false,
      includeUntrustedSkills: true,
    });

    const status = await provider(workspace);

    expect(status.skills).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'local-skill', level: 'project' }),
      ]),
    );
    await fsp.rm(workspace, { recursive: true, force: true });
  });

  // 【補足】設定破損からの復旧状態を示す環境変数（ENV_CORRUPTED_PATH / ENV_WAS_RECOVERED）は、
  // 本来 CLI 起動時の通知用なので、スキル列挙のための設定読み込みで消費（削除）してはならない
  // ことを検証する。
  it('does not consume corruption recovery state while reading disabled skills', async () => {
    vi.spyOn(SkillManager.prototype, 'listSkills').mockResolvedValueOnce([]);
    const qwenHome = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-skills-settings-'),
    );
    const previousQwenHome = process.env['QWEN_HOME'];
    const previousCorruptedPath = process.env[ENV_CORRUPTED_PATH];
    const previousWasRecovered = process.env[ENV_WAS_RECOVERED];
    try {
      process.env['QWEN_HOME'] = qwenHome;
      const userSettingsPath = getUserSettingsPath();
      await fsp.writeFile(userSettingsPath, '{}');
      process.env[ENV_CORRUPTED_PATH] = `${userSettingsPath}.corrupted`;
      process.env[ENV_WAS_RECOVERED] = '1';

      await createWorkspaceSkillsStatusProvider()('/ws');

      expect(process.env[ENV_CORRUPTED_PATH]).toBe(
        `${userSettingsPath}.corrupted`,
      );
      expect(process.env[ENV_WAS_RECOVERED]).toBe('1');
    } finally {
      if (previousQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = previousQwenHome;
      if (previousCorruptedPath === undefined) {
        delete process.env[ENV_CORRUPTED_PATH];
      } else {
        process.env[ENV_CORRUPTED_PATH] = previousCorruptedPath;
      }
      if (previousWasRecovered === undefined) {
        delete process.env[ENV_WAS_RECOVERED];
      } else {
        process.env[ENV_WAS_RECOVERED] = previousWasRecovered;
      }
      await fsp.rm(qwenHome, { recursive: true, force: true });
    }
  });

  // 【補足】disabledLevels: ['bundled'] で同梱スキル（/review を含む）が一覧から消えることを検証する。
  it('hides skills from disabled levels in workspace settings', async () => {
    // No listSkills mock: this exercises the real daemon wiring — the
    // settings.merged.skills?.disabledLevels read, VALID_SKILL_LEVELS
    // filtering, and the getDisabledSkillLevels shim method that the prior
    // daemon regression broke.
    //
    // 日本語
    // listSkills をモックしない。これにより実際のデーモン側の配線、つまり
    // settings.merged.skills?.disabledLevels の読み取り、VALID_SKILL_LEVELS による絞り込み、
    // そして以前のデーモンのリグレッションで壊れた getDisabledSkillLevels シムメソッドを実際に動かす。
    const workspace = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-skills-disabled-levels-'),
    );
    await fsp.mkdir(path.join(workspace, '.qwen'), { recursive: true });
    await fsp.writeFile(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({ skills: { disabledLevels: ['bundled'] } }),
    );
    try {
      const provider = createWorkspaceSkillsStatusProvider();

      const status = await provider(workspace);

      expect(status.initialized).toBe(true);
      expect(status.skills.find((s) => s.level === 'bundled')).toBeUndefined();
      expect(status.skills.find((s) => s.name === 'review')).toBeUndefined();
    } finally {
      await fsp.rm(workspace, { recursive: true, force: true });
    }
  });

  // 【補足】safe mode では disabledLevels を無視し、CLI の子セッションと同じ挙動になる（/review が残る）こと。
  it('ignores disabledLevels in safe mode (matches CLI child session)', async () => {
    const workspace = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-skills-safe-levels-'),
    );
    await fsp.mkdir(path.join(workspace, '.qwen'), { recursive: true });
    await fsp.writeFile(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({ skills: { disabledLevels: ['bundled'] } }),
    );
    const saved = process.env['QWEN_CODE_SAFE_MODE'];
    process.env['QWEN_CODE_SAFE_MODE'] = '1';
    try {
      const provider = createWorkspaceSkillsStatusProvider();

      const status = await provider(workspace);

      expect(status.initialized).toBe(true);
      expect(status.skills.find((s) => s.name === 'review')).toBeDefined();
    } finally {
      if (saved === undefined) {
        delete process.env['QWEN_CODE_SAFE_MODE'];
      } else {
        process.env['QWEN_CODE_SAFE_MODE'] = saved;
      }
      await fsp.rm(workspace, { recursive: true, force: true });
    }
  });

  // 【補足】同じワークスペースへの 2 回の呼び出しで同じ SkillManager インスタンスを再利用する
  // （メモ化）ことを、listSkills の呼び出し対象（mock.instances）が同一であることで検証する。
  it('reuses one SkillManager per workspace across calls', async () => {
    const listSpy = vi.spyOn(SkillManager.prototype, 'listSkills');
    const provider = createWorkspaceSkillsStatusProvider();

    await provider('/ws');
    await provider('/ws');

    // Memoized: the second query reuses the first SkillManager instance, so
    // listSkills is invoked on the same object rather than a freshly-scanned one.
    // （日本語訳）メモ化されている: 2 回目の問い合わせは最初の SkillManager インスタンスを再利用するので、
    // listSkills は新たにスキャンしたオブジェクトではなく同じオブジェクトに対して呼ばれる。
    expect(listSpy).toHaveBeenCalledTimes(2);
    expect(listSpy.mock.instances[0]).toBe(listSpy.mock.instances[1]);
  });

  // 【補足】QWEN_HOME/extensions/<name>/ に拡張機能（qwen-extension.json）とそのスキルを書き出すヘルパー。
  // skillStates はマニフェスト上の各スキルの既定の有効/無効。mcpServers の sentinel は
  // 「スキル列挙のために拡張機能の MCP サーバーを起動してはならない」ことの目印【推測】。
  async function writeExtension(
    name: string,
    skillNames: string[],
    skillStates: Record<string, boolean> = {},
  ) {
    const directory = path.join(qwenHome, 'extensions', name);
    await fsp.mkdir(directory, { recursive: true });
    await fsp.writeFile(
      path.join(directory, 'qwen-extension.json'),
      JSON.stringify({
        name,
        version: '1.0.0',
        displayName: `${name} display`,
        skillStates,
        mcpServers: { sentinel: { command: 'must-not-execute' } },
      }),
    );
    for (const skill of skillNames) {
      // The author-visible name comes from the SKILL.md frontmatter
      // (`parseSkillContent`, skill-load.ts) — the directory name is not part
      // of it. Windows forbids ':' in a path segment, so an authored name like
      // `audit:detail` (the naming-rule cases below) lives in a colon-free
      // directory there while the manifest keeps the real name.
      //
      // 日本語
      // 作者が付けた名前は SKILL.md のフロントマター（skill-load.ts の `parseSkillContent`）から来る。
      // ディレクトリ名はその一部ではない。Windows ではパス要素に ':' を使えないため、`audit:detail` の
      // ような作者名（下の命名規則のケース）は、そこではコロンを含まないディレクトリに置かれ、
      // マニフェストは本来の名前を保持する。
      const skillDir = path.join(directory, 'skills', skill.replace(/:/g, '-'));
      await fsp.mkdir(skillDir, { recursive: true });
      await fsp.writeFile(
        path.join(skillDir, 'SKILL.md'),
        `---\nname: ${skill}\ndescription: ${skill} description\nargument-hint: <input>\nuser-invocable: false\n---\nInstructions`,
      );
    }
    return directory;
  }

  // 【補足】実行時の Config を使わずに、有効な拡張機能と無効（inactive）な拡張機能のスキルを
  // 「拡張機能名:スキル名」で一覧化し、inactive 側は disabledReason: 'inactive_extension' になること、
  // 設定での明示的な有効化でも inactive 拡張機能のスキルは有効にならないこと、
  // 実行中ランタイムの拡張機能更新（refreshTools）を呼ばないことを検証する。
  it('lists active and inactive extension Skills without a runtime Config', async () => {
    const active = await writeExtension('active', ['active-skill']);
    await writeExtension('inactive', ['inactive-skill']);
    await fsp.writeFile(
      path.join(qwenHome, 'extensions', 'extension-enablement.json'),
      JSON.stringify({ inactive: { overrides: ['!*'] } }),
    );
    // A settings opt-in must not enable a Skill whose parent extension is
    // inactive.
    // （日本語訳）設定による明示的な有効化（opt-in）で、親の拡張機能が非アクティブなスキルを有効にしてはならない。
    await fsp.mkdir(path.join(qwenHome, '.qwen'), { recursive: true });
    await fsp.writeFile(
      path.join(qwenHome, '.qwen', 'settings.json'),
      JSON.stringify({ skills: { enabled: ['inactive:inactive-skill'] } }),
    );
    const refreshRuntime = vi.spyOn(ExtensionManager.prototype, 'refreshTools');
    const status = await createWorkspaceSkillsStatusProvider()(qwenHome);
    expect(status.initialized).toBe(true);
    expect(status.skills).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'active:active-skill',
          status: 'ok',
          level: 'extension',
          extensionName: 'active',
          extensionDisplayName: 'active display',
          installedPath: path.join(
            active,
            'skills',
            'active-skill',
            'SKILL.md',
          ),
          argumentHint: '<input>',
          userInvocable: false,
        }),
        expect.objectContaining({
          name: 'inactive:inactive-skill',
          status: 'disabled',
          disabledReason: 'inactive_extension',
          extensionName: 'inactive',
          extensionDisplayName: 'inactive display',
        }),
      ]),
    );
    expect(refreshRuntime).not.toHaveBeenCalled();
  });

  // 【補足】同じ作者名（shared）のスキルが project と複数の拡張機能にあっても、拡張機能側は
  // 名前空間付き（active:shared / inactive:shared）で区別され、project 側（shared）と衝突しないこと。
  it('keeps project and extension Skills with the same authored name distinct', async () => {
    await writeExtension('active', ['shared']);
    await writeExtension('inactive', ['shared']);
    await fsp.writeFile(
      path.join(qwenHome, 'extensions', 'extension-enablement.json'),
      JSON.stringify({ inactive: { overrides: ['!*'] } }),
    );
    const projectSkill = path.join(qwenHome, '.qwen', 'skills', 'shared');
    await fsp.mkdir(projectSkill, { recursive: true });
    await fsp.writeFile(
      path.join(projectSkill, 'SKILL.md'),
      '---\nname: shared\ndescription: Project wins\n---\nBody',
    );
    const status = await createWorkspaceSkillsStatusProvider()(qwenHome);
    expect(
      status.skills.filter((s) => s.name.endsWith('shared')),
    ).toMatchObject([
      { name: 'active:shared', level: 'extension', status: 'ok' },
      {
        name: 'inactive:shared',
        level: 'extension',
        extensionName: 'inactive',
        disabledReason: 'inactive_extension',
      },
      { name: 'shared', level: 'project', status: 'ok' },
    ]);
  });

  // 【補足】ExtensionStore に永続化されたワークスペースごとの拡張機能の有効化状態と、
  // スキル単位のワークスペース上書き（overrides）が反映されることを検証する。
  // - workspace: disabled 設定 → hard、上書きで OFF → default、enabled（大文字小文字無視）→ ok、上書きで ON → ok
  // - other: 拡張機能自体がワークスペース単位で無効 → 全スキルが inactive_extension
  it('uses persisted workspace activation and Skill overrides from the store', async () => {
    await writeExtension(
      'suite',
      ['blocked', 'opt-in', 'overridden', 'default-on'],
      {
        blocked: false,
        'opt-in': false,
        overridden: false,
      },
    );
    const workspace = path.join(qwenHome, 'workspace');
    const other = path.join(qwenHome, 'other');
    await fsp.mkdir(path.join(workspace, '.qwen'), { recursive: true });
    await fsp.writeFile(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({
        skills: { enabled: ['SUITE:OPT-IN'], disabled: ['blocked'] },
      }),
    );
    const manager = new ExtensionManager({
      workspaceDir: workspace,
      isWorkspaceTrusted: true,
    });
    await manager.refreshCache();
    const extension = manager.getLoadedExtensions()[0]!;
    const store = new ExtensionStore();
    await store.setWorkspaceActivation(extension, other, 'disabled');
    await store.setSkillWorkspaceOverrides(
      extension,
      workspace,
      { overridden: true, 'default-on': false },
      0,
    );
    const provider = createWorkspaceSkillsStatusProvider();
    const status = await provider(workspace);
    expect(
      status.skills.filter((s) => s.extensionName === 'suite'),
    ).toMatchObject([
      { name: 'suite:blocked', disabledReason: 'hard' },
      // Manifest default is ON, but the workspace override turns it off.
      // （日本語訳）マニフェストの既定は ON だが、ワークスペースの上書きで OFF になる。
      {
        name: 'suite:default-on',
        status: 'disabled',
        disabledReason: 'default',
      },
      { name: 'suite:opt-in', status: 'ok' },
      { name: 'suite:overridden', status: 'ok' },
    ]);
    const otherStatus = await provider(other);
    expect(
      otherStatus.skills.filter((s) => s.extensionName === 'suite'),
    ).toHaveLength(4);
    expect(
      otherStatus.skills
        .filter((s) => s.extensionName === 'suite')
        .every((s) => s.disabledReason === 'inactive_extension'),
    ).toBe(true);
  });

  // 【補足】名前にコロンを含むスキル（audit:detail）を持つ拡張機能が 2 つある場合、
  // - 'audit:detail' の有効化は修飾なし名なので、どの拡張機能にも効かない（first は disabled のまま）
  // - 'first:audit:detail' なら first だけが有効になり、second には波及しない
  // - 修飾なし名での無効化（disabled）は作者側の制限として優先される
  // ことを検証する（付与のスコープを所有する拡張機能に限定する）。%j はケースを JSON で表示する書式。
  it.each([
    { enabled: ['audit:detail'], disabled: [], first: 'disabled' },
    { enabled: ['first:audit:detail'], disabled: [], first: 'ok' },
    {
      enabled: ['first:audit:detail'],
      disabled: ['audit:detail'],
      first: 'disabled',
    },
  ])(
    'scopes grants to the owning extension and preserves authored restrictions: %j',
    async ({ enabled, disabled, first }) => {
      for (const name of ['first', 'second']) {
        await writeExtension(name, ['audit:detail'], { 'audit:detail': false });
      }
      await fsp.mkdir(path.join(qwenHome, '.qwen'), { recursive: true });
      await fsp.writeFile(
        path.join(qwenHome, '.qwen', 'settings.json'),
        JSON.stringify({ skills: { enabled, disabled } }),
      );
      const status = await createWorkspaceSkillsStatusProvider()(qwenHome);
      expect(
        status.skills.filter((skill) => skill.level === 'extension'),
      ).toMatchObject([
        { name: 'first:audit:detail', status: first },
        { name: 'second:audit:detail', status: 'disabled' },
      ]);
    },
  );

  // 【補足】マニフェストの既定値（default-off: false）が disabledReason: 'default' として現れ、
  // settings.json の変更（明示的な有効化）は次の読み取りで再読み込みされ、拡張機能を削除して
  // invalidate した後は作り直されたカタログから消えることを検証する。
  it('maps manifest defaults, reloads settings, and rebuilds after invalidation', async () => {
    await writeExtension('suite', ['default-off'], { 'default-off': false });
    const workspace = path.join(qwenHome, 'workspace');
    await fsp.mkdir(path.join(workspace, '.qwen'), { recursive: true });
    const provider = createWorkspaceSkillsStatusProvider();
    const readSkill = async () =>
      (await provider(workspace)).skills.find(
        (s) => s.name === 'suite:default-off',
      );
    expect(await readSkill()).toMatchObject({
      status: 'disabled',
      disabledReason: 'default',
    });
    await fsp.writeFile(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({ skills: { enabled: ['suite:default-off'] } }),
    );
    expect(await readSkill()).toMatchObject({ status: 'ok' });
    await fsp.rm(path.join(qwenHome, 'extensions', 'suite'), {
      recursive: true,
    });
    provider.invalidate?.(workspace);
    expect(await readSkill()).toBeUndefined();
  });

  // 【補足】safe mode / 未信頼 / 不活性な未信頼一覧のいずれのモードでも、拡張機能を読み込まない
  // （refreshCacheWithSnapshot を呼ばず、extension レベルのスキルが出ない）ことを検証する。
  it.each(['safe', 'untrusted', 'inert-untrusted'] as const)(
    'does not load extensions in %s mode',
    async (mode) => {
      await writeExtension('suite', ['hidden']);
      if (mode === 'safe') vi.stubEnv('QWEN_CODE_SAFE_MODE', '1');
      const refresh = vi.spyOn(
        ExtensionManager.prototype,
        'refreshCacheWithSnapshot',
      );
      const status = await createWorkspaceSkillsStatusProvider({
        workspaceTrusted: mode !== 'untrusted' && mode !== 'inert-untrusted',
        includeUntrustedSkills: mode === 'inert-untrusted',
      })(qwenHome);
      expect(status.initialized).toBe(true);
      expect(status.skills.some((s) => s.level === 'extension')).toBe(false);
      expect(refresh).not.toHaveBeenCalled();
    },
  );

  // 【補足】extensions がディレクトリでなくファイルの場合（ENOTDIR）は、initialized: false + エラーにすること。
  it('returns an error for an unreadable extension directory', async () => {
    await fsp.writeFile(path.join(qwenHome, 'extensions'), 'not a directory');
    const status = await createWorkspaceSkillsStatusProvider()(qwenHome);
    expect(status).toMatchObject({
      initialized: false,
      skills: [],
      errors: [{ kind: 'skills', status: 'error' }],
    });
    expect(status.errors?.[0]?.error).toContain('ENOTDIR');
  });

  // 【補足】共有ローダー経由で、リンク型インストールの拡張機能（.qwen-extension-install.json の
  // type: 'link' で別の場所を指す）と、Agent Plugin 形式のマニフェスト（plugin.json）の
  // どちらのスキルも列挙されることを検証する。リンク型の installedPath はリンク先の実パスになる。
  it('loads linked extensions and Agent Plugin manifests through the shared loader', async () => {
    const source = await writeExtension('linked', ['linked-skill']);
    const relocated = path.join(qwenHome, 'linked-source');
    await fsp.rename(source, relocated);
    await fsp.mkdir(source);
    await fsp.writeFile(
      path.join(source, '.qwen-extension-install.json'),
      JSON.stringify({ type: 'link', source: relocated }),
    );
    const plugin = await writeExtension('portable', ['portable-skill']);
    await fsp.rm(path.join(plugin, 'qwen-extension.json'));
    await fsp.writeFile(
      path.join(plugin, 'plugin.json'),
      JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
        name: 'portable',
        version: '1.0.0',
      }),
    );
    const status = await createWorkspaceSkillsStatusProvider()(qwenHome);
    expect(status.initialized).toBe(true);
    expect(status.skills).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'linked:linked-skill',
          extensionName: 'linked',
          installedPath: path.join(
            relocated,
            'skills',
            'linked-skill',
            'SKILL.md',
          ),
        }),
        expect.objectContaining({
          name: 'portable:portable-skill',
          extensionName: 'portable',
        }),
      ]),
    );
  });

  // 【補足】拡張機能ストアの読み取り失敗を「初期化済みの空カタログ」としてキャッシュせず、
  // エラーを返したうえで、次の呼び出しで再試行して正しい一覧を返すことを検証する。
  it('does not cache a failed store read as an initialized empty catalog', async () => {
    await writeExtension('suite', ['visible']);
    vi.spyOn(
      ExtensionManager.prototype,
      'refreshCacheWithSnapshot',
    ).mockRejectedValueOnce(new Error('store unavailable'));
    const provider = createWorkspaceSkillsStatusProvider();
    expect(await provider(qwenHome)).toMatchObject({
      initialized: false,
      errors: [{ kind: 'skills', error: 'store unavailable' }],
    });
    expect((await provider(qwenHome)).skills).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'suite:visible', status: 'ok' }),
      ]),
    );
  });

  // 【補足】拡張機能の表示名（多言語の displayName）が、settings の general.language と
  // 環境変数 QWEN_CODE_LANG（優先）・LANG（auto 時に使用）に従って解決されることを検証する。
  // $language / $envLanguage はテスト名にケースのプロパティ値を埋め込む vitest の書式。
  it.each([
    { language: 'zh', envLanguage: '', expected: '扩展' },
    { language: 'zh-CN', envLanguage: '', expected: '扩展' },
    { language: 'en', envLanguage: 'zh', expected: '扩展' },
    { language: 'auto', envLanguage: '', expected: '扩展' },
    { language: 'en', envLanguage: '', expected: 'Extension' },
  ])(
    'resolves extension names for $language with env $envLanguage',
    async ({ language, envLanguage, expected }) => {
      vi.stubEnv('QWEN_CODE_LANG', envLanguage);
      vi.stubEnv('LANG', 'zh_CN.UTF-8');
      for (const name of ['active', 'inactive']) {
        const directory = await writeExtension(name, [`${name}-skill`]);
        const manifestPath = path.join(directory, 'qwen-extension.json');
        const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
        await fsp.writeFile(
          manifestPath,
          JSON.stringify({
            ...manifest,
            displayName: { en: 'Extension', zh: '扩展' },
          }),
        );
      }
      await fsp.writeFile(
        path.join(qwenHome, 'extensions', 'extension-enablement.json'),
        JSON.stringify({ inactive: { overrides: ['!*'] } }),
      );
      await fsp.mkdir(path.join(qwenHome, '.qwen'), { recursive: true });
      await fsp.writeFile(
        path.join(qwenHome, '.qwen', 'settings.json'),
        JSON.stringify({ general: { language } }),
      );
      const status = await createWorkspaceSkillsStatusProvider()(qwenHome);
      expect(status.initialized).toBe(true);
      expect(
        status.skills.filter((s) => s.level === 'extension'),
      ).toMatchObject([
        {
          name: 'active:active-skill',
          extensionDisplayName: expected,
          status: 'ok',
        },
        {
          name: 'inactive:inactive-skill',
          extensionDisplayName: expected,
          disabledReason: 'inactive_extension',
        },
      ]);
    },
  );

  // 【補足】disabledLevels に 'extension' がある場合、有効な拡張機能のスキルは一覧に出さないが、
  // 管理用に inactive 拡張機能のエントリは引き続き表示する（子プロセス側の生成処理と同じ挙動）ことを検証する。
  it('gates extension discovery but still lists inactive entries when the extension level is disabled', async () => {
    await writeExtension('active', ['active-skill']);
    await writeExtension('inactive', ['inactive-skill']);
    await fsp.writeFile(
      path.join(qwenHome, 'extensions', 'extension-enablement.json'),
      JSON.stringify({ inactive: { overrides: ['!*'] } }),
    );
    await fsp.mkdir(path.join(qwenHome, '.qwen'), { recursive: true });
    await fsp.writeFile(
      path.join(qwenHome, '.qwen', 'settings.json'),
      JSON.stringify({ skills: { disabledLevels: ['extension'] } }),
    );
    const refresh = vi.spyOn(
      ExtensionManager.prototype,
      'refreshCacheWithSnapshot',
    );
    const status = await createWorkspaceSkillsStatusProvider()(qwenHome);
    expect(status.initialized).toBe(true);
    // Discovery is gated: no active extension Skill is listed as usable...
    // （日本語訳）検出はゲートされる: 有効な拡張機能のスキルは「使用可能」として一覧に出ない…
    expect(status.skills.some((s) => s.name === 'active:active-skill')).toBe(
      false,
    );
    // ...but inactive management entries still appear, matching the child
    // producer, which appends them unconditionally.
    // （日本語訳）…が、非アクティブな管理用エントリは引き続き表示される。これは無条件にそれらを
    // 追加する子プロセス側の生成処理（producer）と一致させるため。
    expect(status.skills).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'inactive:inactive-skill',
          level: 'extension',
          disabledReason: 'inactive_extension',
        }),
      ]),
    );
    expect(refresh).toHaveBeenCalled();
  });

  // 【補足】設定の言語が変わったら、拡張機能の再読み込み（refreshCacheWithSnapshot は 1 回のまま）なしに
  // 表示名のロケールだけを再解決することを検証する。
  it('re-resolves the extension locale when the configured language changes', async () => {
    vi.stubEnv('QWEN_CODE_LANG', '');
    for (const name of ['active', 'inactive']) {
      const directory = await writeExtension(name, [`${name}-skill`]);
      const manifestPath = path.join(directory, 'qwen-extension.json');
      const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
      await fsp.writeFile(
        manifestPath,
        JSON.stringify({
          ...manifest,
          displayName: { en: 'Extension', zh: '扩展' },
        }),
      );
    }
    await fsp.writeFile(
      path.join(qwenHome, 'extensions', 'extension-enablement.json'),
      JSON.stringify({ inactive: { overrides: ['!*'] } }),
    );
    const workspace = path.join(qwenHome, 'workspace');
    await fsp.mkdir(path.join(workspace, '.qwen'), { recursive: true });
    await fsp.writeFile(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({ general: { language: 'en' } }),
    );
    const refresh = vi.spyOn(
      ExtensionManager.prototype,
      'refreshCacheWithSnapshot',
    );
    const provider = createWorkspaceSkillsStatusProvider();
    const readNames = async () =>
      (await provider(workspace)).skills
        .filter((s) => s.level === 'extension')
        .map((s) => `${s.name}:${s.extensionDisplayName ?? ''}`);
    expect(await readNames()).toEqual([
      'active:active-skill:Extension',
      'inactive:inactive-skill:Extension',
    ]);
    await fsp.writeFile(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({ general: { language: 'zh' } }),
    );
    expect(await readNames()).toEqual([
      'active:active-skill:扩展',
      'inactive:inactive-skill:扩展',
    ]);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  // 【補足】general.language が文字列でない（数値 1）不正な設定でも、カタログ全体を失敗させずに
  // 無視して列挙を続けることを検証する。
  it('ignores a non-string general.language instead of failing the catalog', async () => {
    // Pin the env out of the way ('' loses to settings): an ambient
    // QWEN_CODE_LANG would shadow the invalid setting and leave the
    // non-string guard unexercised.
    //
    // 日本語
    // 環境変数を邪魔にならない値に固定する（'' は settings に負ける）。周囲の環境に QWEN_CODE_LANG が
    // あると不正な設定値を覆い隠してしまい、「文字列でない値」のガードが実行されなくなる。
    vi.stubEnv('QWEN_CODE_LANG', '');
    const workspace = path.join(qwenHome, 'workspace');
    await fsp.mkdir(path.join(workspace, '.qwen'), { recursive: true });
    await fsp.writeFile(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({ general: { language: 1 } }),
    );
    const status = await createWorkspaceSkillsStatusProvider()(workspace);
    expect(status.initialized).toBe(true);
    expect(status.skills.some((s) => s.name === 'review')).toBe(true);
  });

  // 【補足】1 つの inactive 拡張機能内で同じスキル名（dup）が 2 つのディレクトリにあっても、
  // 一覧には 1 件だけ出ること、displayName の無いマニフェストでは extensionDisplayName を持たないことを検証する。
  it('lists a duplicate Skill name within one inactive extension only once', async () => {
    const directory = path.join(qwenHome, 'extensions', 'inactive');
    for (const dir of ['a', 'b']) {
      const skillDir = path.join(directory, 'skills', dir);
      await fsp.mkdir(skillDir, { recursive: true });
      await fsp.writeFile(
        path.join(skillDir, 'SKILL.md'),
        '---\nname: dup\ndescription: dup description\n---\nInstructions',
      );
    }
    await fsp.writeFile(
      path.join(directory, 'qwen-extension.json'),
      JSON.stringify({ name: 'inactive', version: '1.0.0' }),
    );
    await fsp.writeFile(
      path.join(qwenHome, 'extensions', 'extension-enablement.json'),
      JSON.stringify({ inactive: { overrides: ['!*'] } }),
    );
    const status = await createWorkspaceSkillsStatusProvider()(qwenHome);
    const duplicates = status.skills.filter((s) => s.name === 'inactive:dup');
    expect(duplicates).toHaveLength(1);
    expect(duplicates[0]).not.toHaveProperty('extensionDisplayName');
  });

  // 【補足】extensions がリンク先の存在しないシンボリックリンクの場合、空の一覧で成功扱いにせず
  // ENOENT のエラーで fail closed すること（Windows ではシンボリックリンク作成に権限が要るためスキップ）。
  it.skipIf(process.platform === 'win32')(
    'fails closed for a dangling symlink at the extensions root',
    async () => {
      await fsp.symlink(
        path.join(qwenHome, 'missing-target'),
        path.join(qwenHome, 'extensions'),
      );
      const status = await createWorkspaceSkillsStatusProvider()(qwenHome);
      expect(status.initialized).toBe(false);
      expect(status.skills).toEqual([]);
      expect(status.errors?.[0]?.error).toContain('ENOENT');
    },
  );

  // 【補足】extensions を実行権のみ（0o111: 中に入れるが一覧できない）にした場合、EACCES のエラーで
  // fail closed することを検証する。finally で権限を戻すのは一時ディレクトリを削除できるようにするため。
  it.skipIf(!arePermissionBitsEnforced())(
    'fails closed for a searchable but unlistable extensions root',
    async () => {
      const extensionsRoot = path.join(qwenHome, 'extensions');
      await fsp.mkdir(extensionsRoot);
      await fsp.writeFile(
        path.join(extensionsRoot, 'extension-enablement.json'),
        JSON.stringify({}),
      );
      await fsp.chmod(extensionsRoot, 0o111);
      try {
        const status = await createWorkspaceSkillsStatusProvider()(qwenHome);
        expect(status.initialized).toBe(false);
        expect(status.errors?.[0]?.error).toContain('EACCES');
      } finally {
        await fsp.chmod(extensionsRoot, 0o755);
      }
    },
  );

  // 【補足】extensions ディレクトリが無い場合は拡張機能ストアを作らず（extensions / extension-store を
  // 生成する副作用なし）、同梱スキルだけで正常に列挙することを検証する。
  it('does not create an extension store when no extensions directory exists', async () => {
    const refresh = vi.spyOn(
      ExtensionManager.prototype,
      'refreshCacheWithSnapshot',
    );
    const status = await createWorkspaceSkillsStatusProvider()(qwenHome);
    expect(status.initialized).toBe(true);
    expect(status.skills.some((skill) => skill.name === 'review')).toBe(true);
    expect(refresh).not.toHaveBeenCalled();
    await expect(
      fsp.stat(path.join(qwenHome, 'extensions')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(
      fsp.stat(path.join(qwenHome, 'extension-store')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // 【補足】マニフェストが壊れた（不正 JSON）拡張機能は、共有ローダーの挙動どおり黙ってスキップし、
  // 他の正常な拡張機能のスキルは列挙され、カタログ全体はエラーにならないことを検証する。
  it('keeps the shared loader behavior for malformed extension manifests', async () => {
    await writeExtension('healthy', ['healthy-skill']);
    const broken = await writeExtension('broken', ['broken-skill']);
    await fsp.writeFile(path.join(broken, 'qwen-extension.json'), '{invalid');
    const status = await createWorkspaceSkillsStatusProvider()(qwenHome);
    expect(status.initialized).toBe(true);
    expect(status.errors).toBeUndefined();
    expect(
      status.skills
        .filter((skill) => skill.level === 'extension')
        .map((skill) => skill.name),
    ).toEqual(['healthy:healthy-skill']);
  });

  // 【補足】extensions 配下のリンク切れエントリ（dangling symlink）は、伝播されたエラー（ENOENT）として
  // 報告し、カタログを fail closed にすることを検証する（上の「壊れたマニフェスト」とは扱いが異なる）。
  it.skipIf(process.platform === 'win32')(
    'reports propagated errors for a dangling extension entry',
    async () => {
      await writeExtension('healthy', ['healthy-skill']);
      await fsp.symlink(
        path.join(qwenHome, 'missing'),
        path.join(qwenHome, 'extensions', 'dangling'),
      );
      const status = await createWorkspaceSkillsStatusProvider()(qwenHome);
      expect(status.initialized).toBe(false);
      expect(status.skills).toEqual([]);
      expect(status.errors?.[0]?.error).toContain('ENOENT');
    },
  );

  // 【補足】インストール元（git / github-release）が同じリポジトリを指すため拡張機能 ID が衝突する
  // 2 つの拡張機能でも、マニフェストの既定値はそれぞれ別に保たれ（キャッシュ利用の 2 回目も同じ）、
  // ストアのスキル単位の上書きもスキル名ごとに正しく適用される（invalidate 後に反映）ことを検証する。
  it('preserves each manifest default and store override when extension ids collide', async () => {
    for (const [name, type, source] of [
      ['first', 'git', 'https://github.com/example/suite'],
      ['second', 'github-release', 'https://github.com/example/suite.git'],
    ]) {
      const directory = await writeExtension(name!, [`${name}-skill`], {
        [`${name}-skill`]: name !== 'second',
      });
      await fsp.writeFile(
        path.join(directory, '.qwen-extension-install.json'),
        JSON.stringify({ type, source }),
      );
    }
    const manager = new ExtensionManager({
      workspaceDir: qwenHome,
      isWorkspaceTrusted: true,
    });
    await manager.refreshCache();
    const [first, second] = manager.getLoadedExtensions();
    expect(first!.id).toBe(second!.id);
    const provider = createWorkspaceSkillsStatusProvider();
    for (let i = 0; i < 2; i++) {
      const status = await provider(qwenHome);
      expect(status.initialized).toBe(true);
      expect(
        status.skills.filter((s) => s.level === 'extension'),
      ).toMatchObject([
        { name: 'first:first-skill', status: 'ok' },
        {
          name: 'second:second-skill',
          status: 'disabled',
          disabledReason: 'default',
        },
      ]);
    }
    const store = new ExtensionStore();
    await store.setSkillWorkspaceOverrides(
      second!,
      qwenHome,
      { 'first-skill': false, 'second-skill': true },
      0,
    );
    provider.invalidate?.(qwenHome);
    const status = await provider(qwenHome);
    expect(status.initialized).toBe(true);
    expect(status.skills.filter((s) => s.level === 'extension')).toMatchObject([
      {
        name: 'first:first-skill',
        status: 'disabled',
        disabledReason: 'default',
      },
      { name: 'second:second-skill', status: 'ok' },
    ]);
  });

  // 【補足】同じワークスペースへの同時の読み取りは、1 回の列挙（進行中 Promise）を共有することを検証する。
  it('shares one enumeration between concurrent reads', async () => {
    const listSpy = vi.spyOn(SkillManager.prototype, 'listSkills');
    const provider = createWorkspaceSkillsStatusProvider();

    await Promise.all([provider('/ws'), provider('/ws')]);

    expect(listSpy).toHaveBeenCalledOnce();
  });

  // 【補足】列挙の途中（拡張機能読み込みを gate で停止中）に設定変更と invalidate が入った場合、
  // その古い列挙結果をキャッシュに入れず、次の読み取りで新しい設定（disabledLevels: project）で
  // 作り直すことを検証する（epoch による世代チェック）。
  it('rebuilds after an invalidation that lands during an in-flight enumeration', async () => {
    const workspace = path.join(qwenHome, 'workspace');
    const skillDir = path.join(workspace, '.qwen', 'skills', 'alpha');
    await fsp.mkdir(skillDir, { recursive: true });
    await fsp.writeFile(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: alpha\ndescription: Alpha\n---\nInstructions',
    );
    await fsp.mkdir(path.join(qwenHome, 'extensions'), { recursive: true });

    let enter!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original = ExtensionManager.prototype.refreshCacheWithSnapshot;
    vi.spyOn(
      ExtensionManager.prototype,
      'refreshCacheWithSnapshot',
    ).mockImplementation(async function (this: ExtensionManager, options) {
      enter();
      await gate;
      return original.call(this, options);
    });

    const provider = createWorkspaceSkillsStatusProvider();
    const first = provider(workspace);
    await entered;
    await fsp.writeFile(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({ skills: { disabledLevels: ['project'] } }),
    );
    provider.invalidate?.(workspace);
    release();
    await first;

    const status = await provider(workspace);
    expect(status.skills.some((skill) => skill.name === 'alpha')).toBe(false);
  });

  // 【補足】invalidate 後の読み取りは、無効化前に始まった進行中の列挙に相乗りせず、新しい列挙を開始する
  // （別の Promise になり、listSkills が 2 回呼ばれ、後の読み取りだけが新スキル beta を含む）ことを検証する。
  it('starts a post-invalidation read instead of joining the pre-invalidation enumeration', async () => {
    const workspace = path.join(qwenHome, 'workspace');
    const alphaDir = path.join(workspace, '.qwen', 'skills', 'alpha');
    await fsp.mkdir(alphaDir, { recursive: true });
    await fsp.writeFile(
      path.join(alphaDir, 'SKILL.md'),
      '---\nname: alpha\ndescription: Alpha\n---\nInstructions',
    );

    let enter!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original = SkillManager.prototype.listSkills;
    const listSpy = vi
      .spyOn(SkillManager.prototype, 'listSkills')
      .mockImplementation(async function (this: SkillManager) {
        const skills = await original.call(this);
        if (listSpy.mock.calls.length === 1) {
          enter();
          await gate;
        }
        return skills;
      });

    const provider = createWorkspaceSkillsStatusProvider();
    const first = provider(workspace);
    await entered;
    const betaDir = path.join(workspace, '.qwen', 'skills', 'beta');
    await fsp.mkdir(betaDir, { recursive: true });
    await fsp.writeFile(
      path.join(betaDir, 'SKILL.md'),
      '---\nname: beta\ndescription: Beta\n---\nInstructions',
    );
    provider.invalidate?.(workspace);
    const second = provider(workspace);
    expect(second).not.toBe(first);
    release();

    const [firstStatus, secondStatus] = await Promise.all([first, second]);
    expect(listSpy).toHaveBeenCalledTimes(2);
    expect(secondStatus.skills.map((skill) => skill.name)).toContain('beta');
    expect(firstStatus.skills.map((skill) => skill.name)).not.toContain('beta');
  });
});
