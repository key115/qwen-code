/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import JSZip from 'jszip';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { CONFIG_DIR } from '@qwen-code/core';
import { installSkill } from './skillUtils.js';

// 【補足】このファイルの役割: installSkill()（./skillUtils.ts）が ZIP アーカイブ内のシンボリックリンク（symlink）を
// 安全に扱うかを検証する結合テスト。/skills install などでスキルを ZIP から展開する際、悪意あるリンクで
// アーカイブ外のファイル（例: ../../outside）を指させるパストラバーサル（path traversal）攻撃を防ぐ必要がある。
// Windows ではシンボリックリンクの作成に特別な権限が必要なため、describe.skipIf でテスト全体をスキップする。
describe.skipIf(process.platform === 'win32')(
  'installSkill archive symlinks',
  () => {
    let tempDir: string;

    // 【補足】一時ディレクトリを作り、process.cwd() をそこに向ける。'workspace' スコープのインストール先
    // （<cwd>/.qwen/skills/）が一時ディレクトリ配下になり、実プロジェクトを汚さない。
    beforeEach(async () => {
      tempDir = await fs.mkdtemp(
        path.join(os.tmpdir(), 'skill-symlink-integration-'),
      );
      vi.spyOn(process, 'cwd').mockReturnValue(tempDir);
    });

    afterEach(async () => {
      vi.restoreAllMocks();
      await fs.rm(tempDir, { recursive: true, force: true });
    });

    // 【補足】テスト用の ZIP を作る。SKILL.md（スキル定義）と、REFERENCE.md という名前のシンボリックリンクを入れる。
    // ZIP ではリンク先のパスをファイル本文として格納し、unixPermissions の 0o120777（ファイル種別 = シンボリックリンク）で
    // リンクであることを表す。0o100644 は通常ファイル。includeTarget が true ならリンク先の実ファイルも同梱する。
    async function writeArchive(
      linkTarget: string,
      includeTarget: boolean,
    ): Promise<string> {
      const zip = new JSZip();
      zip.file(
        'archive-skill/SKILL.md',
        '---\nname: archive-skill\ndescription: test\n---\nbody',
        { unixPermissions: 0o100644 },
      );
      if (includeTarget) {
        zip.file('archive-skill/assets/reference.md', 'reference', {
          unixPermissions: 0o100644,
        });
      }
      zip.file('archive-skill/REFERENCE.md', linkTarget, {
        unixPermissions: 0o120777,
      });
      const archivePath = path.join(tempDir, 'skill.zip');
      await fs.writeFile(
        archivePath,
        await zip.generateAsync({ type: 'nodebuffer', platform: 'UNIX' }),
      );
      return archivePath;
    }

    // 【補足】アーカイブ内を指すリンクは、インストール後も相対パスのシンボリックリンクとして保たれ、
    // 読み込むとリンク先の内容（'reference'）が得られることを確認する。
    it('rewrites an internal link into the installed Skill', async () => {
      const archivePath = await writeArchive('assets/reference.md', true);

      await installSkill(
        archivePath,
        'workspace',
        undefined,
        () => {},
      );

      const installedReference = path.join(
        tempDir,
        CONFIG_DIR,
        'skills',
        'archive-skill',
        'REFERENCE.md',
      );
      expect((await fs.lstat(installedReference)).isSymbolicLink()).toBe(true);
      expect(path.isAbsolute(await fs.readlink(installedReference))).toBe(false);
      expect(await fs.readFile(installedReference, 'utf8')).toBe('reference');
    });

    // 【補足】'../../outside' のように、パスの字面（lexically）だけでアーカイブ外へ出るリンクは、
    // インストールを拒否して例外を投げることを確認する。
    it('rejects a link that lexically escapes the archive', async () => {
      const archivePath = await writeArchive('../../outside', false);

      await expect(
        installSkill(
          archivePath,
          'workspace',
          undefined,
          () => {},
        ),
      ).rejects.toThrow('symlink points outside the archive');
    });
  },
);
