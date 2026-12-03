/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 主要ツール（Read/Write/Grep/Shell/Edit など）がモデルに渡す
// 関数宣言（名前・説明・パラメータの JSON Schema）をスナップショットとして固定するテスト。
// toMatchSnapshot() は初回実行時に __snapshots__ 配下へ結果を保存し、以後はそれとの差分を検出する。
// ツール定義の変更はモデルの振る舞いやプロンプトキャッシュに影響するため、意図しない変更をレビューで気付けるようにしている。
// 定義の本体は model-family-sets/core-tool-set.ts と dynamic-declaration-helpers.ts にある。
import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  afterAll,
} from 'vitest';

// Tool descriptions are constructed during import and may include the month.
// ツール説明は import 時に組み立てられ、現在の月を含むことがある。
// 【補足】そのため vi.hoisted()（vi.mock と同様にファイル先頭へ巻き上げられ、import より前に実行される）で
// Date だけを偽のタイマーにし、日時を固定する。これが無いと実行月によってスナップショットが変わってしまう。
vi.hoisted(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-09-15T12:00:00Z'));
});
afterAll(() => vi.useRealTimers());

// Mock node:os BEFORE importing coreTools to ensure it uses the mock
// coreTools を import する前に node:os をモックし、確実にモックが使われるようにする。
// 【補足】Shell ツールの説明などは OS によって変わるため、platform() を常に 'linux' にして結果を固定する。
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return {
    ...actual,
    platform: () => 'linux',
  };
});

import { CORE_TOOL_SET } from './model-family-sets/core-tool-set.js';
import {
  getShellDeclaration,
  getExitPlanModeDeclaration,
  getActivateSkillDeclaration,
} from './dynamic-declaration-helpers.js';
import {
  READ_FILE_TOOL_NAME,
  WRITE_FILE_TOOL_NAME,
  GREP_TOOL_NAME,
  GLOB_TOOL_NAME,
  SHELL_TOOL_NAME,
  EDIT_TOOL_NAME,
  WEB_FETCH_TOOL_NAME,
  WRITE_TODOS_TOOL_NAME,
  ASK_USER_TOOL_NAME,
  ENTER_PLAN_MODE_TOOL_NAME,
  EXIT_PLAN_MODE_TOOL_NAME,
  SKILL_TOOL_NAME,
} from '../tool-names.js';

describe('coreTools snapshots', () => {
  const mockPlatform = (platform: string) => {
    vi.stubGlobal(
      'process',
      Object.create(process, {
        platform: {
          get: () => platform,
        },
      }),
    );
  };

  beforeEach(() => {
    vi.resetAllMocks();
    // Stub process.platform to 'linux' by default for deterministic snapshots across OSes
    // どの OS で実行しても同じスナップショットになるよう、既定で process.platform を 'linux' に差し替える。
    mockPlatform('linux');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const tools = [
    { name: READ_FILE_TOOL_NAME, declaration: CORE_TOOL_SET.Read },
    { name: WRITE_FILE_TOOL_NAME, declaration: CORE_TOOL_SET.Write },
    { name: GREP_TOOL_NAME, declaration: CORE_TOOL_SET.Grep },
    {
      name: 'grep_search_ripgrep',
      declaration: CORE_TOOL_SET.GrepRipgrep,
    },
    { name: GLOB_TOOL_NAME, declaration: CORE_TOOL_SET.Glob },
    {
      name: SHELL_TOOL_NAME,
      // First arg is enableBashPtyTools: snapshot the PTY-enabled variant.
      // 第 1 引数は enableBashPtyTools。PTY（疑似端末）有効版の宣言をスナップショットする。
      declaration: getShellDeclaration(true),
    },
    { name: EDIT_TOOL_NAME, declaration: CORE_TOOL_SET.Edit },
    { name: WEB_FETCH_TOOL_NAME, declaration: CORE_TOOL_SET.WebFetch },
    { name: WRITE_TODOS_TOOL_NAME, declaration: CORE_TOOL_SET.TodoWrite },
    { name: ASK_USER_TOOL_NAME, declaration: CORE_TOOL_SET.AskUserQuestion },
    {
      name: ENTER_PLAN_MODE_TOOL_NAME,
      declaration: CORE_TOOL_SET.EnterPlanMode,
    },
    {
      name: EXIT_PLAN_MODE_TOOL_NAME,
      declaration: getExitPlanModeDeclaration(),
    },
    {
      name: SKILL_TOOL_NAME,
      declaration: getActivateSkillDeclaration(),
    },
  ];

  // 【補足】ツールごとに 1 つずつテストケースを動的に生成する（テンプレートリテラルでテスト名を作る）。
  for (const tool of tools) {
    it(`snapshot for tool: ${tool.name}`, () => {
      expect(tool.declaration).toMatchSnapshot();
    });
  }

  // 【補足】Skill ツールのスキーマに '$schema'（JSON Schema の方言を示すメタ情報）が含まれないことを確認する。
  // 一部の LLM プロバイダーは未知のキーを含むスキーマを拒否するため、余計なメタ情報を送らないようにしている【推測】。
  it('omits JSON Schema dialect metadata from the Skill tool schema', () => {
    expect(
      getActivateSkillDeclaration().parametersJsonSchema,
    ).not.toHaveProperty('$schema');
  });

  // 【補足】Edit ツールがモデルに公開するパラメータが、実際に実行で使う 4 つだけ（順序も含め）であることを確認する。
  it('exposes only the executable Edit parameters', () => {
    const schema = CORE_TOOL_SET.Edit.parametersJsonSchema as {
      properties: Record<string, unknown>;
    };
    expect(Object.keys(schema.properties)).toEqual([
      'file_path',
      'old_string',
      'new_string',
      'replace_all',
    ]);
  });

  // 【補足】Skill ツール説明に「使えるスキルは system-reminder に列挙される」「該当すれば最初に呼ぶ」
  // 「一覧にあるスキルだけ呼ぶ」の 3 ルールが残り、不要になった旧文言が含まれないことを確認する。
  it('keeps skill discovery and invocation rules in the Skill tool description', () => {
    const description = getActivateSkillDeclaration().description;

    expect(description).toContain(
      'Available skills appear in system-reminder messages with one-line descriptions',
    );
    expect(description).toContain('call this tool first');
    expect(description).toContain(
      'Only invoke skills from the available listing',
    );
    expect(description).not.toContain('BLOCKING REQUIREMENT');
    expect(description).not.toContain('Directory-scoped skills');
    expect(description).not.toContain('task notification');
  });
});
