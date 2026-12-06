/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONFIG_DIR } from '@qwen-code/core';
import { loadEnvironment, restoreLoadedEnvironment } from './settings.js';

// 【補足】このファイルの役割: ./settings.ts の loadEnvironment()（プロジェクトの <CONFIG_DIR>/.env を
// process.env に注入する）と restoreLoadedEnvironment()（注入した分を元に戻す）の組み合わせを検証するテスト。
// 対話中にプロジェクトを切り替えるとき（interactiveProjectRuntime.ts、ui/hooks/useInteractiveProject.ts）に
// 「前のプロジェクトの環境変数を片付けてから次を読み込む」流れで使われる。
// これが正しくないと、前プロジェクトの API キーなどが次のプロジェクトに漏れ残ってしまう。
describe('project environment replacement', () => {
  let root: string;
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-project-env-'));
    for (const key of [
      'RESUME_ENV_VALUE',
      'RESUME_ENV_OLD_ONLY',
      'RESUME_ENV_HOST',
    ]) {
      vi.stubEnv(key, undefined);
    }
  });
  afterEach(async () => {
    restoreLoadedEnvironment();
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  });

  // 【補足】root/<name>/<CONFIG_DIR>/.env を作り、信頼済みワークスペースとして loadEnvironment() する補助関数。
  async function loadProject(name: string, contents: string) {
    const cwd = path.join(root, name);
    await fs.mkdir(path.join(cwd, CONFIG_DIR), { recursive: true });
    await fs.writeFile(path.join(cwd, CONFIG_DIR, '.env'), contents);
    loadEnvironment({}, cwd, () => ({ isTrusted: true, source: undefined }));
  }

  // 【補足】プロジェクト a → 復元 → プロジェクト b と切り替えたときに、
  //   1. 両方にある RESUME_ENV_VALUE は b の値に置き換わる
  //   2. a にしかない RESUME_ENV_OLD_ONLY は消える（前プロジェクトの値が残らない）
  //   3. もともとホスト（シェル）で設定されていた RESUME_ENV_HOST は .env で上書きされず host のまま
  // ことを確認する。ホスト側の環境変数が .env より優先されるのが基本方針。
  it('replaces injected project values and removes old-only keys without overwriting the host', async () => {
    vi.stubEnv('RESUME_ENV_HOST', 'host');
    await loadProject(
      'a',
      'RESUME_ENV_VALUE=a\nRESUME_ENV_OLD_ONLY=old\nRESUME_ENV_HOST=project-a',
    );
    restoreLoadedEnvironment();
    await loadProject('b', 'RESUME_ENV_VALUE=b\nRESUME_ENV_HOST=project-b');
    expect(process.env['RESUME_ENV_VALUE']).toBe('b');
    expect(process.env['RESUME_ENV_OLD_ONLY']).toBeUndefined();
    expect(process.env['RESUME_ENV_HOST']).toBe('host');
  });

  // 【補足】注入後に別の処理（外部）が process.env を書き換えた場合、restoreLoadedEnvironment() はその値を
  // 消したり戻したりしない。「自分が入れた値のままのときだけ片付ける」ことで、他者の変更を壊さない。
  // その結果、値が存在するとみなされ、b の .env でも上書きされない。
  it('preserves a value changed by another runtime owner after injection', async () => {
    await loadProject('a', 'RESUME_ENV_VALUE=a');
    process.env['RESUME_ENV_VALUE'] = 'external-update';
    restoreLoadedEnvironment();
    await loadProject('b', 'RESUME_ENV_VALUE=b');
    expect(process.env['RESUME_ENV_VALUE']).toBe('external-update');
  });

  // 【補足】Cloud Shell 環境（CLOUD_SHELL=true）でも GOOGLE_CLOUD_PROJECT を特別扱いせず、普通の環境変数と
  // 同じ規則（ホストに値があればホスト優先、無ければ .env の値、復元で元に戻る）で扱うことを確認する。
  it.each([undefined, 'host-project'])(
    'treats Cloud Shell variables as ordinary environment variables (host project: %s)',
    async (hostProject) => {
      vi.stubEnv('CLOUD_SHELL', 'true');
      vi.stubEnv('GOOGLE_CLOUD_PROJECT', hostProject);
      await loadProject('a', 'RESUME_ENV_VALUE=a');
      expect(process.env['GOOGLE_CLOUD_PROJECT']).toBe(hostProject);
      restoreLoadedEnvironment();
      await loadProject('b', 'GOOGLE_CLOUD_PROJECT=project-b');
      expect(process.env['GOOGLE_CLOUD_PROJECT']).toBe(hostProject ?? 'project-b');
      restoreLoadedEnvironment();
      expect(process.env['GOOGLE_CLOUD_PROJECT']).toBe(hostProject);
    },
  );
});
