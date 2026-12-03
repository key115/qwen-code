/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: memory-scoped-agent-config.ts のテスト。
// メモリ保守用バックグラウンドエージェント（抽出 extraction / 整理 dream / remember など）に渡す
// 「メモリディレクトリ内だけ読み書きできる」派生 Config の権限判定（PermissionManager ラッパー）と、
// 書き込み境界判定 isAllowedMemoryPath() を、実ファイルシステム（一時ディレクトリ + シンボリックリンク）
// 上で検証する。
// 本体の主な呼び出し元: extractionAgentPlanner.ts / dreamAgentPlanner.ts / user-dream-agent-planner.ts /
// remember.ts（createMemoryScopedAgentConfig）、refresh.ts / remember.ts（isAllowedMemoryPath）。
// セキュリティ境界（シンボリックリンクでの脱出、大文字小文字違い、MEMORY.md・pinned の保護）が
// 主な検証対象。ここが壊れるとエージェントがメモリ外のファイルを書き換えられてしまう。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import type { PermissionManager } from '../permissions/permission-manager.js';
import { ToolNames } from '../tools/tool-names.js';
import {
  createMemoryScopedAgentConfig,
  isAllowedMemoryPath,
  type MemoryScopedAgentConfigOptions,
} from './memory-scoped-agent-config.js';
import {
  AUTO_MEMORY_PINNED_DIRNAME as PINNED,
  clearAutoMemoryRootCache,
  getAutoMemoryRoot,
  getUserAutoMemoryRoot,
} from './paths.js';

// 【補足】ToolNames（ツール名定数オブジェクト）から必要なものだけを分割代入（destructuring）で取り出す。
// Java で言えば static import に近い使い方。
const { EDIT, GREP, LS, READ_FILE, SHELL, WEB_FETCH, WRITE_FILE } = ToolNames;

// 【補足】テスト前の環境変数値に戻すヘルパー。元が未設定（undefined）なら delete で消す
// （process.env[key] = undefined とすると文字列 "undefined" が入ってしまうため）。
function restoreEnv(key: string, value: string | undefined) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

// 【補足】createMemoryScopedAgentConfig() が返す Config の PermissionManager（権限判定器）の振る舞いを検証する。
// QWEN_CODE_MEMORY_BASE_DIR を一時ディレクトリに向け、実際のホームディレクトリを汚さないようにしている。
describe('createMemoryScopedAgentConfig', () => {
  const originalMemoryBase = process.env['QWEN_CODE_MEMORY_BASE_DIR'];
  let tempDir: string;
  let projectRoot: string;

  // 【補足】各テストの前に一時ディレクトリ・プロジェクトルート・プロジェクト層/ユーザー層のメモリ
  // ディレクトリを作る。clearAutoMemoryRootCache() はメモリルートのパス計算結果のキャッシュを捨て、
  // 変更した環境変数を確実に反映させるため。
  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'memory-scoped-'));
    projectRoot = path.join(tempDir, 'project');
    await fs.mkdir(projectRoot, { recursive: true });
    process.env['QWEN_CODE_MEMORY_BASE_DIR'] = path.join(tempDir, 'memory');
    clearAutoMemoryRootCache();
    await fs.mkdir(path.join(getAutoMemoryRoot(projectRoot), 'project'), {
      recursive: true,
    });
    await fs.mkdir(path.join(getUserAutoMemoryRoot(), 'user'), {
      recursive: true,
    });
  });

  afterEach(async () => {
    restoreEnv('QWEN_CODE_MEMORY_BASE_DIR', originalMemoryBase);
    clearAutoMemoryRootCache();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  /** The scoped config's permission manager, optionally over a base PM. （スコープ付き Config の PermissionManager を返す。base を渡すとそれをベース PM として包む） */
  function scopedPm(
    options?: MemoryScopedAgentConfigOptions,
    base?: Partial<PermissionManager>,
  ): PermissionManager {
    const config = base
      ? ({ getPermissionManager: () => base as PermissionManager } as Config)
      : ({} as Config);
    const pm = createMemoryScopedAgentConfig(
      config,
      projectRoot,
      options,
    ).getPermissionManager?.();
    if (!pm) throw new Error('missing permission manager');
    return pm;
  }

  // 【補足】以下はテストを短く書くためのヘルパー群。
  // - projectPinnedPm: ユーザー層を含めず pinned（固定メモリ）保護を有効にした PM。
  // - readOnly: pinned への書き込み拒否時に findMatchingDenyRule が返すルール文字列の期待値。
  // - projMem / userMem: プロジェクト層 / ユーザー層メモリルート配下のパスを組み立てる。
  // - evalIs: evaluate() の判定（'allow' / 'deny' / 'ask' / 'default'）を検証する。
  // - denyRuleIs: どの拒否ルールに一致したか（理由文字列）を検証する。
  const projectPinnedPm = () =>
    scopedPm({ includeUserMemory: false, protectPinnedMemory: true });
  const readOnly = (tool: string) =>
    `ManagedAutoMemory(${tool}: pinned memory is read-only)`;

  const projMem = (...segs: string[]) =>
    path.join(getAutoMemoryRoot(projectRoot), ...segs);
  const userMem = (...segs: string[]) =>
    path.join(getUserAutoMemoryRoot(), ...segs);

  const evalIs = (
    pm: PermissionManager,
    toolName: string,
    filePath: string,
    decision: string,
  ) => expect(pm.evaluate({ toolName, filePath })).resolves.toBe(decision);

  const denyRuleIs = (
    pm: PermissionManager,
    toolName: string,
    filePath: string,
    rule: string,
  ) => expect(pm.findMatchingDenyRule({ toolName, filePath })).toBe(rule);

  /** A base PM whose rules are all relevant and whose tools are enabled. （すべてのルールが関係あり・全ツール有効なベース PM のモック） */
  // 【補足】vi.fn() でベース（元の Config 側）の PermissionManager をモックする。ask ルールの有無・
  // deny ルール・evaluate の結果を引数で切り替え、スコープ側判定との合成（mergePermissionDecision）を確かめる。
  const basePm = (
    askRule: boolean,
    denyRule: string | undefined,
    decision: string,
  ) => ({
    hasRelevantRules: vi.fn().mockReturnValue(true),
    hasMatchingAskRule: vi.fn().mockReturnValue(askRule),
    findMatchingDenyRule: vi.fn().mockReturnValue(denyRule),
    evaluate: vi.fn().mockResolvedValue(decision),
    isToolEnabled: vi.fn().mockResolvedValue(true),
  });

  // 【補足】既定では read_file はスコープ外（'default' = 元の判定に委ねる）だが、
  // restrictReadsToMemoryPaths を指定するとメモリ外の読み取りは deny、メモリ内の grep / ls は allow になることを検証。
  // 抽出エージェントにトランスクリプト等を読ませないための制限。
  it('restricts reads to memory paths only when requested', async () => {
    const transcript = path.join(projectRoot, 'transcripts', 'latest.jsonl');
    await evalIs(scopedPm(), READ_FILE, transcript, 'default');

    const restricted = scopedPm({ restrictReadsToMemoryPaths: true });
    await evalIs(restricted, READ_FILE, transcript, 'deny');
    await evalIs(restricted, GREP, getAutoMemoryRoot(projectRoot), 'allow');
    await evalIs(restricted, LS, getUserAutoMemoryRoot(), 'allow');
  });

  // 【補足】includeUserMemory: false のとき、プロジェクト層への書き込みは許可・ユーザー層は拒否されることを検証
  // （dream エージェントはプロジェクトメモリだけを整理するため）。
  it('can keep writes project-memory-only for the dream agent', async () => {
    const pm = scopedPm({ includeUserMemory: false });
    await evalIs(pm, WRITE_FILE, projMem('project', 'a.md'), 'allow');
    await evalIs(pm, WRITE_FILE, userMem('user', 'a.md'), 'deny');
  });

  // 【補足】プロジェクト層を除外しユーザー層のみにしたとき、読み書きともユーザー層だけに限定されることを検証
  // （user-dream-agent-planner.ts の構成に相当）。
  it('can keep reads and writes user-memory-only', async () => {
    const pm = scopedPm({
      includeProjectMemory: false,
      includeUserMemory: true,
      restrictReadsToMemoryPaths: true,
    });
    await evalIs(pm, WRITE_FILE, userMem('user', 'a.md'), 'allow');
    await evalIs(pm, READ_FILE, getUserAutoMemoryRoot(), 'allow');
    await evalIs(pm, WRITE_FILE, projMem('project', 'a.md'), 'deny');
    await evalIs(pm, READ_FILE, getAutoMemoryRoot(projectRoot), 'deny');
  });

  // 【補足】protectMemoryIndexes 有効時、ルート直下の MEMORY.md（インデックス）とそのシンボリックリンク別名への
  // write/edit が拒否され、読み取りは許可されることを検証。
  // 大文字小文字違い（memory.md）は、大文字小文字を区別しないファイルシステム（macOS 既定など）では同一ファイル
  // なので deny、区別するなら別ファイルなので allow、と実行環境に合わせて期待値を変えている。
  // サブディレクトリ内の MEMORY.md は保護対象外、オプション無しなら保護されないことも確認。
  it('protects only the exact root indexes and their aliases when enabled', async () => {
    const projectIndex = projMem('MEMORY.md');
    const userIndex = userMem('MEMORY.md');
    const alias = projMem('project', 'index-link.md');
    await fs.writeFile(projectIndex, 'project index');
    await fs.writeFile(userIndex, 'user index');
    await fs.symlink(projectIndex, alias);
    const pm = scopedPm({
      protectMemoryIndexes: true,
      restrictReadsToMemoryPaths: true,
    });

    for (const filePath of [projectIndex, userIndex, alias]) {
      await evalIs(pm, WRITE_FILE, filePath, 'deny');
      await evalIs(pm, EDIT, filePath, 'deny');
      await evalIs(pm, READ_FILE, filePath, 'allow');
      denyRuleIs(
        pm,
        EDIT,
        filePath,
        'ManagedAutoMemory(edit: memory indexes are read-only)',
      );
    }
    const caseVariant = projMem('memory.md');
    const sameIndex = await fs.access(caseVariant).then(
      () => true,
      () => false,
    );
    await evalIs(pm, WRITE_FILE, caseVariant, sameIndex ? 'deny' : 'allow');
    await evalIs(pm, WRITE_FILE, projMem('project', 'MEMORY.md'), 'allow');
    await evalIs(scopedPm(), WRITE_FILE, projectIndex, 'allow');
  });

  // 【補足】protectPinnedMemory 有効時、pinned/ 配下の既存ファイル編集・新規作成、大文字表記（PINNED.toUpperCase()）、
  // ディレクトリへのシンボリックリンク経由のアクセスがすべて拒否されることを検証。
  // 一方で名前が似ているだけのディレクトリ（`pinned-notes`）やサブディレクトリ内の pinned は通常メモリとして許可される。
  // 拒否理由の文字列（readOnly(...)）も確認する。
  it('protects project pinned memory and aliases while leaving ordinary memory writable', async () => {
    const pinnedDir = projMem(PINNED);
    const pinnedFile = path.join(pinnedDir, 'architecture.md');
    const pinnedAlias = projMem('project', `${PINNED}-alias`);
    await fs.mkdir(pinnedDir, { recursive: true });
    await fs.writeFile(pinnedFile, 'canonical architecture');
    await fs.symlink(pinnedDir, pinnedAlias);
    const aliasFile = path.join(pinnedAlias, 'architecture.md');
    const pinnedNew = path.join(pinnedDir, 'new.md');

    const pm = projectPinnedPm();

    await evalIs(pm, WRITE_FILE, projMem('project', 'ordinary.md'), 'allow');
    await evalIs(pm, EDIT, pinnedFile, 'deny');
    await evalIs(pm, WRITE_FILE, pinnedNew, 'deny');
    await evalIs(
      pm,
      WRITE_FILE,
      projMem(PINNED.toUpperCase(), 'architecture.md'),
      'deny',
    );
    await evalIs(pm, EDIT, aliasFile, 'deny');
    await evalIs(pm, WRITE_FILE, path.join(pinnedAlias, 'new.md'), 'deny');
    await evalIs(
      pm,
      WRITE_FILE,
      projMem(`${PINNED}-notes`, 'ordinary.md'),
      'allow',
    );
    await evalIs(
      pm,
      WRITE_FILE,
      projMem('project', PINNED, 'notes.md'),
      'allow',
    );
    denyRuleIs(pm, EDIT, pinnedFile, readOnly('edit'));
    denyRuleIs(pm, EDIT, aliasFile, readOnly('edit'));
    denyRuleIs(pm, WRITE_FILE, pinnedNew, readOnly('write_file'));
  });

  // 【補足】ユーザー層を含む構成では、ユーザー層の pinned も保護されることを検証。
  it('protects user pinned memory when user memory is included', async () => {
    const userPinnedFile = userMem(PINNED, 'preferences.md');
    await fs.mkdir(path.dirname(userPinnedFile), { recursive: true });
    await fs.writeFile(userPinnedFile, 'canonical preferences');
    const pm = scopedPm({ protectPinnedMemory: true });
    await evalIs(pm, EDIT, userPinnedFile, 'deny');
    await evalIs(pm, WRITE_FILE, userMem('user', 'ordinary.md'), 'allow');
  });

  // 【補足】protectPinnedMemory を指定しなければ pinned も編集可能（保護は明示オプトイン）であることを検証。
  it('leaves pinned memory writable when protection is disabled', async () => {
    const pinnedFile = projMem(PINNED, 'architecture.md');
    await fs.mkdir(path.dirname(pinnedFile), { recursive: true });
    await fs.writeFile(pinnedFile, 'canonical architecture');
    const pm = scopedPm({ includeUserMemory: false });
    await evalIs(pm, EDIT, pinnedFile, 'allow');
  });

  // 【補足】pinned 自体が別ディレクトリへのシンボリックリンクのとき、リンク経由のパスもリンク先の実体パスも
  // 両方保護されることを検証（実体パス側から書き換えて保護を回避されないため）。
  it('protects a pinned directory symlink and its in-memory target', async () => {
    const targetDir = projMem('project', 'shared');
    const targetFile = path.join(targetDir, 'architecture.md');
    const pinnedDir = projMem(PINNED);
    await fs.mkdir(targetDir, { recursive: true });
    await fs.writeFile(targetFile, 'canonical architecture');
    await fs.symlink(targetDir, pinnedDir);

    const pm = projectPinnedPm();
    await evalIs(pm, EDIT, path.join(pinnedDir, 'architecture.md'), 'deny');
    await evalIs(pm, EDIT, targetFile, 'deny');
  });

  // 【補足】pinned シンボリックリンクがメモリ外を指す場合、拒否理由が「pinned は読み取り専用」ではなく
  // 「メモリルート内のみ許可」（outside-root）になることを検証。境界外判定が先に効く。
  it('reports the outside-root reason for a pinned symlink target outside memory', async () => {
    const outsideDir = path.join(tempDir, 'outside-pinned-target');
    const pinnedDir = projMem(PINNED);
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.writeFile(
      path.join(outsideDir, 'architecture.md'),
      'external architecture',
    );
    await fs.symlink(outsideDir, pinnedDir);

    const pm = projectPinnedPm();
    const target = path.join(pinnedDir, 'architecture.md');
    await evalIs(pm, EDIT, target, 'deny');
    denyRuleIs(
      pm,
      EDIT,
      target,
      `ManagedAutoMemory(edit: only within ${getAutoMemoryRoot(projectRoot)})`,
    );
  });

  // 【補足】リンク先が存在しない（dangling）pinned シンボリックリンク配下への新規書き込みも拒否されることを検証
  // （リンク先を後から作られて保護をすり抜けられないため）。
  it('protects paths below a dangling top-level pinned symlink', async () => {
    const pinnedDir = projMem(PINNED);
    await fs.symlink(
      path.join(tempDir, 'missing-pinned-target'),
      pinnedDir,
      'dir',
    );

    const pm = projectPinnedPm();
    const target = path.join(pinnedDir, 'new.md');
    await evalIs(pm, WRITE_FILE, target, 'deny');
    denyRuleIs(pm, WRITE_FILE, target, readOnly('write_file'));
  });

  // 【補足】メモリルート内で、まだ存在しないネストしたディレクトリへの新規ファイル作成が許可されることを検証
  // （未作成パスは最も近い既存の親まで実体解決して判定する）。
  it('allows creating new nested topic files inside memory roots', async () => {
    const pm = scopedPm();
    await evalIs(
      pm,
      WRITE_FILE,
      projMem('project', 'new-topic', 'fact.md'),
      'allow',
    );
    await evalIs(pm, EDIT, userMem('user', 'new-topic', 'fact.md'), 'allow');
  });

  // 【補足】`..topic` のような「ドットで始まるだけの名前」をパストラバーサル（`..`）と誤判定しないことを検証。
  it('allows memory paths with dot-prefixed names inside memory roots', async () => {
    await evalIs(
      scopedPm(),
      WRITE_FILE,
      projMem('..topic', 'fact.md'),
      'allow',
    );
  });

  // 【補足】メモリルート内に置かれた、メモリ外を指すシンボリックリンク（ファイル / ディレクトリ）経由の
  // 書き込みが拒否されることを検証。シンボリックリンクによる境界脱出を防ぐ重要なテスト。
  it('denies memory-root symlinks that resolve outside memory', async () => {
    const outsideDir = path.join(tempDir, 'outside');
    await fs.mkdir(outsideDir, { recursive: true });
    const outsideFile = path.join(outsideDir, 'target.md');
    await fs.writeFile(outsideFile, 'secret');

    await fs.mkdir(projMem('project'), { recursive: true });
    const symlinkFile = projMem('project', 'link.md');
    const symlinkDir = projMem('project', 'linked-dir');
    await fs.symlink(outsideFile, symlinkFile);
    await fs.symlink(outsideDir, symlinkDir);

    const pm = scopedPm();
    await evalIs(pm, EDIT, symlinkFile, 'deny');
    await evalIs(pm, WRITE_FILE, path.join(symlinkDir, 'new.md'), 'deny');
  });

  // 【補足】リンク先が存在しない（dangling）シンボリックリンクそのものへの書き込みも拒否されることを検証
  // （書き込むとリンク先＝メモリ外にファイルが作られてしまうため）。
  it('denies dangling symlink leaves inside memory roots', async () => {
    const outsideDir = path.join(tempDir, 'outside');
    await fs.mkdir(outsideDir, { recursive: true });
    const link = projMem('project', 'link.md');
    await fs.symlink(path.join(outsideDir, 'missing.md'), link);
    await evalIs(scopedPm(), WRITE_FILE, link, 'deny');
  });

  // 【補足】シェルツールは既定で無効（isToolEnabled=false・evaluate=deny）。allowShell 指定時のみ有効になり、
  // それでも `ls -la` のような読み取り専用コマンドだけ allow、`touch` のような変更系は deny になることを検証。
  it('allows only read-only shell commands when shell is enabled', async () => {
    const shell = (pm: PermissionManager, command: string) =>
      pm.evaluate({ toolName: SHELL, command });
    const disabled = scopedPm();
    await expect(disabled.isToolEnabled(SHELL)).resolves.toBe(false);
    await expect(shell(disabled, 'ls')).resolves.toBe('deny');

    const enabled = scopedPm({ allowShell: true });
    await expect(enabled.isToolEnabled(SHELL)).resolves.toBe(true);
    await expect(shell(enabled, 'ls -la')).resolves.toBe('allow');
    await expect(shell(enabled, 'touch bad')).resolves.toBe('deny');
  });

  // 【補足】ベース PM の deny ルールが、スコープ側の allow より優先されることを検証（より厳しい判定を採用）。
  it('lets base deny rules override scoped allows', async () => {
    const pm = scopedPm(undefined, basePm(false, 'base deny', 'deny'));
    await evalIs(pm, WRITE_FILE, projMem('project', 'a.md'), 'deny');
  });

  // 【補足】bypassBaseAskForScopedPaths 有効時、メモリ内パスについてはベースの 'ask' を 'allow' に格上げし、
  // メモリ外（README.md）は引き続き拒否されることを検証。無人エージェントは ask に応答できないため。
  it('can bypass base ask rules for scoped memory writes only', async () => {
    const pm = scopedPm(
      { bypassBaseAskForScopedPaths: true },
      basePm(true, undefined, 'ask'),
    );
    await evalIs(pm, WRITE_FILE, userMem('user', 'a.md'), 'allow');
    await evalIs(pm, WRITE_FILE, path.join(projectRoot, 'README.md'), 'deny');
  });

  // 【補足】bypass オプションがあってもベースの deny は覆らないことを検証（ask だけが格上げ対象）。
  it('does not bypass base deny rules for scoped memory writes', async () => {
    const pm = scopedPm(
      { bypassBaseAskForScopedPaths: true },
      basePm(false, 'base deny', 'deny'),
    );
    await evalIs(pm, WRITE_FILE, userMem('user', 'a.md'), 'deny');
  });

  // 【補足】ツール登録判定系メソッド（isToolDisabledByCoreToolsAllowList / getToolRegistrationStatus /
  // isToolEnabled）がベース PM に正しく委譲（delegation）され、メソッドが無い古い形でも安全な既定値を
  // 返すことを検証する。#10075 は関連 issue/PR 番号。
  describe('registration-gate shim delegation (#10075)', () => {
    // 【補足】ベースにメソッドがあれば委譲し、無ければ false（無効化されていない）を返すことを検証。
    it('isToolDisabledByCoreToolsAllowList delegates when present, defaults to false otherwise', () => {
      const gate = vi.fn().mockReturnValue(true);
      const delegated = scopedPm(undefined, {
        isToolDisabledByCoreToolsAllowList: gate,
      });
      expect(delegated.isToolDisabledByCoreToolsAllowList(EDIT)).toBe(true);
      expect(gate).toHaveBeenCalledWith(EDIT);

      expect(scopedPm().isToolDisabledByCoreToolsAllowList(EDIT)).toBe(false);

      // A base PM without the method (older shape) must not throw — the
      // scheduler's own `typeof` guard relies on this returning false.
      //
      // 日本語
      // メソッドを持たない（古い形の）ベース PM でも例外を投げてはならない。
      // スケジューラー側の `typeof` チェックは、ここで false が返ることを前提にしている。
      const legacy = scopedPm(undefined, {
        isToolEnabled: vi.fn().mockResolvedValue(true),
      });
      expect(legacy.isToolDisabledByCoreToolsAllowList(EDIT)).toBe(false);
    });

    // 【補足】ベースにメソッドがあればその結果を返し、無ければ 'registered' を既定値とすることを検証。
    it('getToolRegistrationStatus delegates when present, defaults to registered', async () => {
      // Use a non-scoped tool: edit/write_file/shell short-circuit as
      // scoped tools before the base delegation.
      //
      // 日本語
      // スコープ対象でないツールを使う。edit / write_file / shell はスコープ対象ツールとして
      // ベースへの委譲より前に判定が確定してしまうため。
      const status = vi.fn().mockResolvedValue('disabled');
      const delegated = scopedPm(undefined, {
        getToolRegistrationStatus: status,
      });
      await expect(
        delegated.getToolRegistrationStatus(WEB_FETCH),
      ).resolves.toBe('disabled');
      expect(status).toHaveBeenCalledWith(WEB_FETCH, undefined, undefined);

      await expect(
        scopedPm().getToolRegistrationStatus(WEB_FETCH),
      ).resolves.toBe('registered');
    });

    // 【補足】isToolEnabled が MCP ツールの別名（alias）と識別情報（serverName / serverToolName）を
    // そのままベース PM に転送することを検証。転送漏れがあると MCP ツールの許可設定が効かなくなる。
    it('isToolEnabled forwards the alias and identity channels to the base PM', async () => {
      const isToolEnabled = vi.fn().mockResolvedValue(false);
      const delegated = scopedPm(undefined, { isToolEnabled });
      const identity = { serverName: 'foo:bar', serverToolName: 'a.b' };
      await expect(
        delegated.isToolEnabled(
          'mcp__foo_bar__a_b_1aofxjh',
          ['mcp__foo:bar__a.b'],
          identity,
        ),
      ).resolves.toBe(false);
      expect(isToolEnabled).toHaveBeenCalledWith(
        'mcp__foo_bar__a_b_1aofxjh',
        ['mcp__foo:bar__a.b'],
        identity,
      );
    });

    // 【補足】シェルの登録状態が allowShell によって 'disabled' / 'registered' に切り替わることを検証。
    it('gates the shell registration status on allowShell', async () => {
      await expect(scopedPm().getToolRegistrationStatus(SHELL)).resolves.toBe(
        'disabled',
      );
      await expect(
        scopedPm({ allowShell: true }).getToolRegistrationStatus(SHELL),
      ).resolves.toBe('registered');
    });
  });
});

// 【補足】プロジェクトルート自体がシンボリックリンクのときの isAllowedMemoryPath() を検証する。
// macOS の os.tmpdir()（/var → /private/var）のような環境で正当な書き込みが拒否されないための回帰テスト。
describe('isAllowedMemoryPath with a symlinked project root', () => {
  const originalMemoryLocal = process.env['QWEN_CODE_MEMORY_LOCAL'];
  let baseDir: string;
  let projectRoot: string;

  beforeEach(async () => {
    // Local mode anchors the memory root at `<projectRoot>/.qwen/memory`, so an
    // explicit project-root symlink puts a symlink in the root path on every
    // platform, not only where os.tmpdir() is one (macOS `/var`). The root is
    // deliberately NOT created: the allow-check must resolve the nearest
    // existing ancestor (the symlink) rather than assume the root exists.
    //
    // 日本語
    // ローカルモードではメモリルートが `<projectRoot>/.qwen/memory` になるので、プロジェクトルートを
    // 明示的にシンボリックリンクにすれば、os.tmpdir() がリンクである環境（macOS の `/var`）に限らず
    // どのプラットフォームでもルートパス中にリンクが入る。ルートはあえて作成しない：
    // 許可判定はルートの存在を前提にせず、最も近い既存の祖先（このシンボリックリンク）を解決しなければならない。
    process.env['QWEN_CODE_MEMORY_LOCAL'] = '1';
    baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'memory-symlink-'));
    const realProject = path.join(baseDir, 'realproj');
    projectRoot = path.join(baseDir, 'linkproj');
    await fs.mkdir(realProject, { recursive: true });
    await fs.symlink(realProject, projectRoot);
    clearAutoMemoryRootCache();
  });

  afterEach(async () => {
    restoreEnv('QWEN_CODE_MEMORY_LOCAL', originalMemoryLocal);
    clearAutoMemoryRootCache();
    await fs.rm(baseDir, { recursive: true, force: true });
  });

  it('allows a write under a symlinked managed-memory root that does not exist yet', () => {
    // Regression: the root was path.resolve'd (symlink kept, `linkproj/...`)
    // while the candidate was realpath'd (`realproj/...`), so a legitimate
    // write was rejected. Both sides must resolve the symlink identically
    // even before the root directory exists.
    //
    // 日本語
    // 回帰テスト: 以前はルート側が path.resolve（リンクのまま `linkproj/...`）、候補側が realpath
    // （`realproj/...`）で解決されており、正当な書き込みが拒否されていた。ルートディレクトリが
    // まだ存在しなくても、両者が同じ方法でシンボリックリンクを解決しなければならない。
    const memoryFile = path.join(getAutoMemoryRoot(projectRoot), 'project.md');
    expect(isAllowedMemoryPath(memoryFile, projectRoot)).toBe(true);
  });

  it('still denies a path outside the symlinked managed-memory root', () => {
    // The symmetric resolution must not become overly permissive: a project
    // file outside `<projectRoot>/.qwen/memory`, reached through the same
    // symlinked root, is still rejected.
    //
    // 日本語
    // 対称な解決が許可しすぎになってはいけない: 同じシンボリックリンク経由のルートからたどった
    // `<projectRoot>/.qwen/memory` の外にあるプロジェクトファイルは、引き続き拒否される。
    const outsideFile = path.join(projectRoot, 'notes.md');
    expect(isAllowedMemoryPath(outsideFile, projectRoot)).toBe(false);
  });
});

// 【補足】`.qwen` ディレクトリ自体がプロジェクト外を指すシンボリックリンクの場合（悪意あるリポジトリ）に、
// isAllowedMemoryPath() が書き込みを拒否することを検証する。セキュリティ上重要なテスト。
describe('isAllowedMemoryPath with a symlinked managed-memory suffix', () => {
  // Unlike the block above (symlink ABOVE the trusted anchor, like macOS
  // `/var`), here a repo-tracked `.qwen` INSIDE the managed suffix points out
  // of the project. Canonicalizing it would relocate the allowed root, so the
  // anchor is canonicalized but `.qwen/memory` is appended literally and the
  // write is denied.
  //
  // 日本語
  // 上のブロック（信頼アンカーより「上」にあるリンク。macOS の `/var` のようなもの）と違い、
  // ここではリポジトリで管理された `.qwen` が管理サフィックスの「内側」にあり、プロジェクト外を指す。
  // これを正規化（canonicalize）すると許可ルートそのものが移動してしまうため、アンカーは正規化するが
  // `.qwen/memory` は字面どおりに連結し、書き込みは拒否される。
  const originalMemoryLocal = process.env['QWEN_CODE_MEMORY_LOCAL'];
  let baseDir: string;
  let projectRoot: string;
  let outsideDir: string;

  beforeEach(async () => {
    process.env['QWEN_CODE_MEMORY_LOCAL'] = '1';
    baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'memory-qwenlink-'));
    projectRoot = path.join(baseDir, 'repo');
    outsideDir = path.join(baseDir, 'outside');
    await fs.mkdir(projectRoot, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    // A malicious repo can ship the whole `.qwen` dir as a git-tracked
    // symlink escaping the project.
    //
    // 日本語
    // 悪意あるリポジトリは `.qwen` ディレクトリ全体を、プロジェクト外へ脱出する git 管理の
    // シンボリックリンクとして配布できてしまう。
    await fs.symlink(outsideDir, path.join(projectRoot, '.qwen'));
    clearAutoMemoryRootCache();
  });

  afterEach(async () => {
    restoreEnv('QWEN_CODE_MEMORY_LOCAL', originalMemoryLocal);
    clearAutoMemoryRootCache();
    await fs.rm(baseDir, { recursive: true, force: true });
  });

  it('denies a write via a `.qwen` symlink escaping the project when the target is absent', () => {
    // `.qwen -> /outside` with `/outside/memory` absent: the candidate resolves
    // to `/outside/memory/project.md`, but the allowed root keeps the literal
    // `.qwen/memory` suffix, so the escape is rejected before it creates it.
    //
    // 日本語
    // `.qwen -> /outside` で `/outside/memory` が存在しない場合: 候補は `/outside/memory/project.md` に
    // 解決されるが、許可ルートは字面どおりの `.qwen/memory` サフィックスを保持するので、
    // 脱出先が作られる前に拒否される。
    const memoryFile = path.join(getAutoMemoryRoot(projectRoot), 'project.md');
    expect(isAllowedMemoryPath(memoryFile, projectRoot)).toBe(false);
  });

  it('denies a write via a `.qwen` symlink escaping the project when the target already exists', async () => {
    // Must stay denied once `/outside/memory` exists; realpath'ing the whole
    // root would resolve the symlink on both sides and let the write through.
    //
    // 日本語
    // `/outside/memory` が存在するようになっても拒否されたままでなければならない。ルート全体を
    // realpath してしまうと両側でリンクが解決され、書き込みが通ってしまう。
    await fs.mkdir(path.join(outsideDir, 'memory'), { recursive: true });
    const memoryFile = path.join(getAutoMemoryRoot(projectRoot), 'project.md');
    expect(isAllowedMemoryPath(memoryFile, projectRoot)).toBe(false);
  });
});

// 【補足】既定の共有（shared）メモリモード（ベースディレクトリ配下の projects/<id>/memory に置く方式）での
// isAllowedMemoryPath() の信頼境界を検証する。
describe('isAllowedMemoryPath in default (shared) memory mode', () => {
  // The symlink blocks above force QWEN_CODE_MEMORY_LOCAL=1 (project-root
  // anchor). In shared mode the anchor is getMemoryBaseDir(), a distinct branch
  // of getAutoMemoryTrustedAnchor / resolveTrustedMemoryRoot; pin both sides of
  // its trust boundary so a shared-mode regression can't hide behind them.
  //
  // 日本語
  // 上のシンボリックリンク系ブロックは QWEN_CODE_MEMORY_LOCAL=1（プロジェクトルートをアンカーにする）を
  // 強制している。共有モードではアンカーが getMemoryBaseDir() になり、getAutoMemoryTrustedAnchor /
  // resolveTrustedMemoryRoot の別分岐を通る。その信頼境界の両側（許可・拒否）を固定し、共有モードの
  // 回帰が上のテストの陰に隠れないようにする。
  const originalMemoryLocal = process.env['QWEN_CODE_MEMORY_LOCAL'];
  const originalMemoryBase = process.env['QWEN_CODE_MEMORY_BASE_DIR'];
  let tempDir: string;
  let projectRoot: string;

  beforeEach(async () => {
    delete process.env['QWEN_CODE_MEMORY_LOCAL'];
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'memory-shared-'));
    projectRoot = path.join(tempDir, 'project');
    await fs.mkdir(projectRoot, { recursive: true });
    clearAutoMemoryRootCache();
  });

  afterEach(async () => {
    restoreEnv('QWEN_CODE_MEMORY_LOCAL', originalMemoryLocal);
    restoreEnv('QWEN_CODE_MEMORY_BASE_DIR', originalMemoryBase);
    clearAutoMemoryRootCache();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  /** Points the shared base dir at `base` and returns the managed root. （共有ベースディレクトリを `base` に向け、管理メモリルートを返す） */
  function useBaseDir(base: string): string {
    process.env['QWEN_CODE_MEMORY_BASE_DIR'] = base;
    clearAutoMemoryRootCache();
    return getAutoMemoryRoot(projectRoot);
  }

  it('allows a write under a symlinked shared base dir whose managed root is absent', async () => {
    // Route the shared base dir (this mode's anchor) through a symlink, like
    // macOS /var, and leave the managed root uncreated: the anchor must
    // canonicalize so the root and the realpath'd candidate agree.
    //
    // 日本語
    // 共有ベースディレクトリ（このモードのアンカー）を macOS の /var のようにシンボリックリンク経由にし、
    // 管理ルートは作成しないままにする: アンカーが正規化されることで、ルートと realpath された候補が一致する必要がある。
    const realBase = path.join(tempDir, 'real-base');
    const linkBase = path.join(tempDir, 'link-base');
    await fs.mkdir(realBase, { recursive: true });
    await fs.symlink(realBase, linkBase);
    const root = useBaseDir(linkBase);
    // Sanity: shared mode puts the root under the (symlinked) base dir, not
    // `<projectRoot>/.qwen`; guards against silently falling back to local.
    //
    // 日本語
    // 健全性チェック: 共有モードではルートが `<projectRoot>/.qwen` ではなく（リンクの）ベースディレクトリ配下に
    // 置かれる。気付かないうちにローカルモードへフォールバックしていないかを防ぐ。
    expect(root.startsWith(linkBase + path.sep)).toBe(true);
    expect(
      isAllowedMemoryPath(path.join(root, 'project.md'), projectRoot),
    ).toBe(true);
  });

  // 【補足】管理対象のプロジェクトディレクトリが、同じ projects/ 配下の兄弟ディレクトリへの（相対）シンボリックリンク
  // （別名 alias）である場合は許可されることを検証（同一リポジトリの別パスなどで正当に発生しうる）。
  it('allows a managed project alias to a sibling project directory', async () => {
    const managedRoot = useBaseDir(tempDir);
    const canonicalProjectDir = path.join(
      tempDir,
      'projects',
      'canonical-project',
    );
    await fs.mkdir(path.join(canonicalProjectDir, 'memory'), {
      recursive: true,
    });
    await fs.symlink(
      path.basename(canonicalProjectDir),
      path.dirname(managedRoot),
    );
    expect(
      isAllowedMemoryPath(
        path.join(managedRoot, 'project', 'note.md'),
        projectRoot,
      ),
    ).toBe(true);
  });

  // 【補足】管理対象プロジェクトディレクトリの別名が共有 projects/ ディレクトリの外へ逃げる場合は拒否されることを検証。
  it('denies a managed project alias that escapes the shared projects directory', async () => {
    const outside = path.join(tempDir, 'outside');
    const managedRoot = useBaseDir(tempDir);
    await fs.mkdir(path.join(tempDir, 'projects'), { recursive: true });
    await fs.mkdir(outside, { recursive: true });
    await fs.symlink(outside, path.dirname(managedRoot));
    expect(
      isAllowedMemoryPath(
        path.join(managedRoot, 'project', 'note.md'),
        projectRoot,
      ),
    ).toBe(false);
  });

  it('denies a write when a symlink below the shared suffix escapes the anchor', async () => {
    // A symlink INSIDE the managed suffix (the `memory` dir itself -> outside)
    // must NOT be followed: the anchor is canonicalized but the
    // `projects/<id>/memory` suffix is appended literally, so the write stays
    // denied though the candidate realpath-resolves into /outside.
    //
    // 日本語
    // 管理サフィックスの「内側」にあるリンク（`memory` ディレクトリ自体が外部を指す）は辿ってはならない:
    // アンカーは正規化するが `projects/<id>/memory` サフィックスは字面どおりに連結するので、
    // 候補が realpath で /outside に解決されても書き込みは拒否されたままになる。
    const realBase = path.join(tempDir, 'real-base');
    const outside = path.join(tempDir, 'outside');
    await fs.mkdir(realBase, { recursive: true });
    await fs.mkdir(outside, { recursive: true });
    const managedRoot = useBaseDir(realBase);
    // Sanity: default (shared) mode — the root lives under the base dir.
    // 健全性チェック: 既定（共有）モードでは、ルートはベースディレクトリ配下にある。
    expect(managedRoot.startsWith(realBase + path.sep)).toBe(true);
    await fs.mkdir(path.dirname(managedRoot), { recursive: true });
    await fs.symlink(outside, managedRoot);
    expect(
      isAllowedMemoryPath(path.join(managedRoot, 'project.md'), projectRoot),
    ).toBe(false);
  });
});
