/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: commands/agents/list.ts の handleList()（`qwen agents list`）が
// --setting-sources（設定ソースの絞り込み）をどう解釈して loadCliConfig() に渡すかを検証する。
// 主な検証点:
//   1. サブコマンドのオプション値が親コマンドに奪われて空でも、生の process.argv から復元できること
//   2. ソースを 'project' に絞っても、フォルダー信頼（folder trust）情報が入ったユーザー設定層は残すこと
//   3. サブコマンド自身が値を解析できていれば、その値を優先すること
// loadCliConfig はモックし、第 3 引数（オプション）や第 1 引数（設定）に何が渡されたかだけを見る。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/core';

// 【補足】vi.hoisted() は vi.mock() のファクトリーより先に評価される変数を作る仕組み。
// vi.mock は巻き上げ（hoist）でファイル先頭に移動するため、通常の const を参照すると
// 未初期化エラーになる。ここで作った mocks.loadCliConfig をモックとテスト本体の両方で共有する。
const mocks = vi.hoisted(() => ({ loadCliConfig: vi.fn() }));

// 【補足】CLI 用 Config 生成（重い初期化を伴う）を差し替え、呼び出し引数だけ記録する。
vi.mock('../../config/config.js', () => ({
  loadCliConfig: mocks.loadCliConfig,
}));
// 【補足】読み込み元ラベルの定数だけを返す軽量モック。表示用の文字列が決まっていれば十分なため。
vi.mock('../../utils/agentUtils.js', () => ({
  AGENT_SOURCE_LABELS: {
    flag: 'Flag',
    project: 'Project',
    user: 'User',
    plugin: 'Plugin',
    'built-in': 'Built-in',
  },
}));
// 【補足】chalk（端末の色付けライブラリ）の dim を素通しにし、出力に ANSI エスケープが混ざらないようにする。
vi.mock('chalk', () => ({ default: { dim: (text: string) => text } }));

import { handleList } from './list.js';

// 【補足】各テストの前にモックを初期化し、エージェントが 0 件の最小限の Config を返すようにする。
// handleList は config.initialize() → getAgentRegistry().getAllDiscoveredDefinitions() を呼ぶので、
// その形だけ用意している（Java でいうスタブオブジェクト）。
beforeEach(() => {
  mocks.loadCliConfig.mockReset();
  mocks.loadCliConfig.mockResolvedValue({
    initialize: async () => undefined,
    getAgentRegistry: () => ({ getAllDiscoveredDefinitions: () => [] }),
  });
});

describe('agents list setting sources', () => {
  // 【補足】`qwen agents list --setting-sources project` と打った場合を再現する。
  // 親子コマンドで同名オプションがあると commander は親側に値を渡すため、handleList には
  // settingSources: undefined が届く。それでも argv の再走査で ['project'] を復元できることを確認。
  // process.argv を書き換えるので、finally で必ず元に戻す（他テストへの汚染防止）。
  // stdout.write もモックして一覧出力でテストログが汚れないようにしている。
  it('recovers the sources the parent command captured from the raw argv', async () => {
    const argv = process.argv;
    const write = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
    process.argv = [
      'node',
      'qwen',
      'agents',
      'list',
      '--setting-sources',
      'project',
    ];
    try {
      await handleList({ settingSources: undefined });
      expect(mocks.loadCliConfig.mock.calls[0]?.[2]).toMatchObject({
        settingSources: ['project'],
      });
    } finally {
      process.argv = argv;
      write.mockRestore();
    }
  });

  // 【補足】一時ディレクトリに「ホームの ~/.qwen/settings.json」と「プロジェクト」を作り、
  // ユーザー設定でフォルダー信頼を有効化し、プロジェクトを信頼済みディレクトリに登録する。
  // --setting-sources project で絞っても、信頼情報（trustDirectories）は loadCliConfig の
  // 第 1 引数（マージ済み設定）に残っていなければならない。消えるとプロジェクトのエージェントが
  // 「未信頼フォルダー」として表示されなくなる、という回帰を防ぐテスト。
  // Storage.getGlobalConfigDir と process.cwd を spyOn で差し替え、実際のホームを触らないようにしている。
  it('keeps the user settings layer so folder trust survives --setting-sources', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agents-list-trust-'));
    const userDir = join(root, 'home', '.qwen');
    const projectDir = join(root, 'project');
    mkdirSync(userDir, { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(
      join(userDir, 'settings.json'),
      JSON.stringify({
        security: { folderTrust: { enabled: true } },
        permissions: { trustDirectories: [projectDir] },
      }),
    );
    const storage = vi
      .spyOn(Storage, 'getGlobalConfigDir')
      .mockReturnValue(userDir);
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(projectDir);
    const argv = process.argv;
    const write = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
    process.argv = [
      'node',
      'qwen',
      'agents',
      'list',
      '--setting-sources',
      'project',
    ];
    try {
      await handleList({ settingSources: undefined });
      const call = mocks.loadCliConfig.mock.calls.at(-1);
      // The trust record lives in the user layer; it must not be filtered away,
      // or the project agents are dropped as untrusted.
      // 信頼状態はユーザー層に記録される。ここでその層を除外すると、プロジェクトの
      // エージェントが未信頼とみなされ一覧から消える。
      expect(call?.[0]?.merged?.permissions?.trustDirectories).toEqual([
        projectDir,
      ]);
      expect(call?.[2]).toMatchObject({ settingSources: ['project'] });
    } finally {
      process.argv = argv;
      write.mockRestore();
      cwd.mockRestore();
      storage.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  // 【補足】サブコマンド側で settingSources: ['user'] が解析済みなら、argv 再走査より優先されることを確認。
  it('prefers the value the subcommand option parsed itself', async () => {
    const write = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
    try {
      await handleList({ settingSources: ['user'] });
      expect(mocks.loadCliConfig.mock.calls[0]?.[2]).toMatchObject({
        settingSources: ['user'],
      });
    } finally {
      write.mockRestore();
    }
  });
});
