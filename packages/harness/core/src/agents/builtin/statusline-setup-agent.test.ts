/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentLoopContext } from '../../config/agent-loop-context.js';
import { buildStatusLineInput } from '../../statusline/buildStatusLineInput.js';
import { StatusLineSetupAgent } from './statusline-setup-agent.js';

// 【補足】このファイルの役割: 組み込みサブエージェント「statusline-setup」（statusline-setup-agent.ts）のテスト。
// このエージェントはユーザーのステータスライン用スクリプトを書くが、そのとき頼りにするのは
// システムプロンプト内に書かれた「stdin で渡される JSON のフィールド一覧」だけである。
// 実際に JSON を作るのは src/statusline/buildStatusLineInput.ts なので、
// 「プロンプトの記載」と「実際の出力」がずれていないか（契約テスト / contract test）を中心に検証する。
// ほかに、設定ディレクトリのパスが環境変数で差し替えられること、使うシェルツールが Config に従うことも確認する。

/**
 * A payload with every optional source populated. Used by the contract tests
 * below to check the agent's documented field list against reality.
 *
 * 日本語
 * 省略可能な入力元をすべて埋めたペイロード（JSON データ）を作る。下の契約テストで、
 * エージェントのプロンプトに書かれたフィールド一覧が実際の出力と一致するかを確かめるのに使う。
 * 【補足】Optional なフィールド（session_name, worktree など）は値が無いと出力から省かれるため、
 * 全部入りにしないと「出力され得るフィールド」を網羅できない。
 */
function buildMaximalInput() {
  return buildStatusLineInput({
    sessionId: 'sess-1',
    sessionName: 'Refactor the parser',
    cwd: '/work/.worktrees/feature',
    transcriptPath: '/tmp/sessions/sess-1.jsonl',
    permissionMode: 'acceptEdits',
    projectDir: '/work',
    addedDirs: ['/other'],
    modelId: 'ultimate',
    modelDisplayName: 'Ultimate',
    version: '1.2.3',
    totalLinesAdded: 1,
    totalLinesRemoved: 2,
    totalInputTokens: 100,
    totalOutputTokens: 20,
    contextWindowSize: 1000,
    usedPercentage: 10,
    remainingPercentage: 90,
    vimMode: 'INSERT',
    agentName: 'reviewer',
    worktree: {
      name: 'feature',
      path: '/work/.worktrees/feature',
      branch: 'feature',
      original_cwd: '/work',
      original_branch: 'main',
    },
  });
}

/**
 * Every key name quoted inside the prompt's stdin JSON example, at any depth.
 * The example carries `//` annotations, so it cannot simply be JSON.parsed.
 *
 * 日本語
 * プロンプト内の「stdin で受け取る JSON の例」に書かれたキー名を、ネストの深さに関係なくすべて集める。
 * この例には `//` の注釈が付いているので、そのまま JSON.parse することはできない。
 * 【補足】手順:
 *   1. 例の開始位置（"receive the following JSON input via stdin"）と終了位置
 *      （"You can use this JSON data in your command"）をプロンプトから探す
 *   2. その範囲を切り出し、正規表現 `"キー名":` に合うものを全部拾う
 *   3. 重複を除くため Set にして返す
 *   開始/終了の文言が見つからなければ expect で即失敗させ、プロンプト変更に気付けるようにしている。
 */
function documentedFieldNames(prompt: string): Set<string> {
  const start = prompt.indexOf('receive the following JSON input via stdin');
  const end = prompt.indexOf('You can use this JSON data in your command');
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const block = prompt.slice(start, end);
  return new Set(
    [...block.matchAll(/"([a-z_]+)"\s*:/g)].map((match) => match[1]),
  );
}

/** Recursively collect every key name present in an emitted payload. （実際に出力されたペイロードに含まれるキー名を、再帰的にすべて集める。） */
// 【補足】配列なら各要素を、オブジェクトなら各キーを登録してから値を再帰的にたどる。
// プリミティブ値（文字列・数値・null など）に達したら何もせず返す。`into` は結果を貯める Set で、
// デフォルト引数で初回だけ新しく作り、再帰呼び出しでは同じ Set を使い回す。
function emittedFieldNames(
  value: unknown,
  into = new Set<string>(),
): Set<string> {
  if (Array.isArray(value)) {
    for (const child of value) emittedFieldNames(child, into);
    return into;
  }
  if (!value || typeof value !== 'object') return into;
  for (const [key, child] of Object.entries(value)) {
    into.add(key);
    emittedFieldNames(child, into);
  }
  return into;
}

// 【補足】設定ディレクトリ（ユーザー設定のルート）のパスがプロンプトに正しく埋め込まれるかの検証。
describe('StatusLineSetupAgent config paths', () => {
  // 【補足】vi.stubEnv で差し替えた環境変数を元に戻し、モジュールキャッシュも捨てる。
  // statusline-setup-agent.ts は設定パスをモジュール読み込み時に 1 回だけ計算するので、
  // キャッシュを残すと他のテストに差し替えたパスが漏れてしまう。
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  // 【補足】ブランド用の環境変数（EXAMPLE_CONFIG_DIR など）で設定ディレクトリを完全なパスに上書きした場合、
  // プロンプトにはその完全パス（/tmp/full-root/...）が使われ、「~/<ディレクトリ名>」形式が出ないことを確認する。
  // 手順: 環境変数を設定 → vi.resetModules() でキャッシュを消す → 動的 import でモジュールを読み直す
  // （静的 import 済みのモジュールは環境変数変更前の値で計算済みのため、読み直しが必要）。
  it('uses the complete user config root in its instructions', async () => {
    vi.stubEnv('BRAND_ENV_PREFIX', 'EXAMPLE_');
    vi.stubEnv('EXAMPLE_CONFIG_DIR_NAME', 'abc');
    vi.stubEnv('EXAMPLE_CONFIG_DIR', '/tmp/full-root');
    vi.stubEnv('EXAMPLE_CN_CONFIG_DIR_NAME', 'abc');
    vi.stubEnv('EXAMPLE_CN_CONFIG_DIR', '/tmp/full-root');
    vi.resetModules();
    const { StatusLineSetupAgent } = await import(
      './statusline-setup-agent.js'
    );

    const definition = StatusLineSetupAgent({
      config: { getDefaultShellToolName: () => 'Bash' },
    } as unknown as AgentLoopContext);
    const prompt = definition.promptConfig.systemPrompt;

    expect(prompt).toContain(
      path.join('/tmp/full-root', 'statusline-command.sh'),
    );
    expect(prompt).toContain(path.join('/tmp/full-root', 'settings.json'));
    expect(prompt).not.toContain('~/abc');
  });
});

/**
 * The agent writes the user's statusline script straight from the field list in
 * its own system prompt. A field promised there but never emitted becomes a
 * `jq` null and a visibly missing segment in the user's status line, so the two
 * lists have to be checked against each other in both directions.
 *
 * 日本語
 * このエージェントは、自分のシステムプロンプトに書かれたフィールド一覧だけを見てユーザーの
 * ステータスライン用スクリプトを書く。プロンプトで約束しているのに実際には出力されないフィールドがあると、
 * `jq` で読んだ値が null になり、ユーザーのステータスラインで一部が目に見えて欠ける。
 * そのため 2 つの一覧（プロンプトの記載と実際の出力）を双方向に突き合わせて確認する必要がある。
 * 【注意: 実装との差異】この説明は下の 'StatusLineSetupAgent field contract' の describe について
 * 述べたものだが、実際には直後の 'StatusLineSetupAgent shell capability' の上に置かれている。
 */
// 【補足】エージェントが使うシェルツールが、Config.getDefaultShellToolName() の返す
// シェル（Bash または PowerShell）だけになっているかを検証する。もう一方のシェルは含まれない。
describe('StatusLineSetupAgent shell capability', () => {
  it.each(['Bash', 'PowerShell'] as const)(
    'uses its own Config shell: %s',
    (shell) => {
      const definition = StatusLineSetupAgent({
        config: { getDefaultShellToolName: () => shell },
      } as unknown as AgentLoopContext);
      expect(definition.toolConfig?.tools).toContain(shell);
      expect(definition.toolConfig?.tools).not.toContain(
        shell === 'Bash' ? 'PowerShell' : 'Bash',
      );
    },
  );
});

// 【補足】プロンプトに書かれたフィールド一覧と buildStatusLineInput() の実際の出力との契約テスト。
// 3 つの観点で確認する:
//   1. プロンプトが約束するフィールドはすべて実際に出力され得る（出せないものを約束しない）
//   2. 実際に出力されるトップレベルのフィールドはすべてプロンプトに書かれている（書き漏れがない）
//   3. 条件付きで省略されるフィールドには "// Optional" の注釈があり、スクリプトが欠落に備えられる
describe('StatusLineSetupAgent field contract', () => {
  const prompt =
    StatusLineSetupAgent({
      config: { getDefaultShellToolName: () => 'Bash' },
    } as unknown as AgentLoopContext).promptConfig.systemPrompt ?? '';

  it('promises no field that buildStatusLineInput cannot emit', () => {
    const emitted = emittedFieldNames(buildMaximalInput());
    const undeliverable = [...documentedFieldNames(prompt)].filter(
      (name) => !emitted.has(name),
    );
    expect(undeliverable).toEqual([]);
  });

  it('documents every top-level field that is actually emitted', () => {
    const undocumented = Object.keys(buildMaximalInput()).filter(
      (name) => !documentedFieldNames(prompt).has(name),
    );
    expect(undocumented).toEqual([]);
  });

  it('marks the conditional fields as optional so scripts degrade gracefully', () => {
    for (const conditional of [
      'session_name',
      'added_dirs',
      'agent',
      'worktree',
    ]) {
      const line = prompt
        .split('\n')
        .find((candidate) => candidate.includes(`"${conditional}"`));
      expect(line, `no prompt line documents "${conditional}"`).toBeDefined();
      expect(line, `"${conditional}" is not marked Optional`).toMatch(
        /\/\/\s*Optional/,
      );
    }
  });
});
