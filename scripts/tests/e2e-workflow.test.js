/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: E2E/TUI 関連の GitHub Actions ワークフロー（.github/workflows/tui-parity.yml、
// e2e.yml）と、そこから呼ばれるシェルスクリプト（.github/scripts/run-e2e-tests.sh、apt ミラーのプローブ等）を
// YAML / 文字列として読み、CI の挙動を固定するメタテスト。AGENTS.md の
// 「ワークフローを変えたら scripts/tests のメタテストも更新する」ルールの主要な対象。
// 主な describe:
//   - 'TUI product evidence'            : PR の変更ファイルから「どの TUI 検証レーンを走らせるか」を決める
//                                         分類スクリプト（actions/github-script の中身）を実際に実行して検証する
//   - 'e2e workflow'                     : e2e.yml のキャンセル方針・シャード再試行・Docker ロック・ディスク下限・
//                                         ビルド共有・インストール再試行などの「形」を固定する
//   - 'installed npm acceptance workflow' / 'installed distribution matrix workflow'
//                                       : npm からインストールした製品での受け入れテストのジョブ構成を固定する
// GitHub Actions の `${{ ... }}` 式は、JavaScript とほぼ同じ構文であることを利用し、new Function で評価して検証している。

import {
  existsSync,
  readFileSync,
  readdirSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
} from 'node:fs';
import { execFile, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';

describe('TUI product evidence', () => {
  const workflow = parse(
    readFileSync('.github/workflows/tui-parity.yml', 'utf8'),
  );
  const steps = workflow.jobs.parity.steps;
  // 【補足】changes ジョブの actions/github-script に書かれた JS 本文を、async 関数として組み立て直したもの。
  // AsyncFunction コンストラクタは公開されていないため、async アロー関数のプロトタイプから取り出している。
  // 引数 github / context / core は、github-script が本番で注入するオブジェクトと同じ名前。
  const classify = new (Object.getPrototypeOf(async () => {}).constructor)(
    'github',
    'context',
    'core',
    workflow.jobs.changes.steps[0].with.script,
  );
  const serverFile = 'packages/managed-agent-server/src/main/java/Service.java';
  const companionFile =
    'packages/vscode-ide-companion/src/services/settingsWriter.ts';
  // 【補足】impact(files, count, eventName, apiError): 偽の github（PR ファイル一覧 API）・context・core を与えて
  // 分類スクリプトを実行し、core.setOutput で出力された値（outputs: レーンごとの 'true'/'false' と reason）を返す。
  // apiError を渡すと API 呼び出しが失敗するケースを再現できる。ジョブサマリーへの書き込みも検証する。
  async function impact(
    files,
    count = files.length,
    eventName = 'pull_request',
    apiError,
  ) {
    const github = {
      paginate: vi.fn().mockResolvedValue(files),
      rest: { pulls: { listFiles: vi.fn() } },
    };
    if (apiError) github.paginate.mockRejectedValue(apiError);
    const outputs = {};
    const summary = {
      addHeading: vi.fn().mockReturnThis(),
      addTable: vi.fn().mockReturnThis(),
      addRaw: vi.fn().mockReturnThis(),
      write: vi.fn().mockResolvedValue(),
    };
    const core = {
      setOutput: (key, value) => {
        outputs[key] = value;
      },
      setFailed: vi.fn(),
      summary,
    };
    // A real dispatch payload carries no `pull_request` key. Handing the
    // dispatch case a populated one would keep this suite green if the
    // `context.payload.pull_request` read were ever hoisted above the
    // eventName guard, while every real dispatch then throws.
    //
    // 日本語
    // 実際の workflow_dispatch のペイロードには `pull_request` キーが無い。dispatch のケースに値入りのものを渡すと、
    // `context.payload.pull_request` の読み取りが eventName のガードより前に移動されてもこのスイートは緑のままになり、
    // 一方で本物の dispatch はすべて例外を投げるようになってしまう。だから dispatch では空オブジェクトを渡す。
    const payload =
      eventName === 'pull_request'
        ? { pull_request: { number: 15261, changed_files: count } }
        : {};
    await classify(
      github,
      {
        eventName,
        repo: { owner: 'QwenLM', repo: 'qwen-code' },
        payload,
      },
      core,
    );
    if (eventName === 'pull_request') {
      expect(github.paginate).toHaveBeenCalledWith(
        github.rest.pulls.listFiles,
        {
          owner: 'QwenLM',
          repo: 'qwen-code',
          pull_number: 15261,
          per_page: 100,
        },
      );
    } else {
      expect(github.paginate).not.toHaveBeenCalled();
    }
    expect(summary.write).toHaveBeenCalledOnce();
    expect(summary.addRaw).toHaveBeenCalledWith(outputs.reason);
    return { outputs, core };
  }
  // 【補足】component レーン（最低限の TUI 検証）が必要と判定されたかだけを返す簡易版。
  const required = async (...args) =>
    (await impact(...args)).outputs.component === 'true';

  // 【補足】ジョブ/ステップの `if:` 式を、needs.changes の結果・cancelled()・github.event_name を与えて評価する。
  // 式が無い（undefined）ステップは常に実行されるので true を返す。
  const condition = (
    expression,
    outputs,
    result = 'success',
    cancelled = false,
    event = 'pull_request',
  ) => {
    if (!expression) return true;
    return new Function(
      'needs',
      'cancelled',
      'github',
      `return (${expression.slice(3, -2)});`,
    )({ changes: { result, outputs } }, () => cancelled, { event_name: event });
  };
  const named = (job, prefix) =>
    workflow.jobs[job].steps.find((step) => step.name?.startsWith(prefix));
  const lanes = [
    'component',
    'render',
    'input',
    'recovery',
    'integration',
    'full',
  ];
  // 【補足】選んだレーンだけ 'true'、他は 'false' にした outputs の期待値を作る。
  const flags = (selected) =>
    Object.fromEntries(
      lanes.map((lane) => [lane, String(selected.includes(lane))]),
    );

  it.each([
    ['packages/cli/src/ui/components/LoadingIndicator.tsx', ['component']],
    ['packages/core/src/utils/debugLogger.ts', ['component']],
    ['packages/new-dependency/src/unknown.ts', ['component']],
    [
      'packages/cli/src/ui/opentui/status-line-text.ts',
      ['component', 'render'],
    ],
    ['packages/core/src/telemetry/uiTelemetry.ts', ['component', 'render']],
    ['packages/cli/src/ui/opentui/clipboard.ts', ['component', 'input']],
    [
      'packages/cli/src/ui/components/shared/text-buffer.ts',
      ['component', 'input'],
    ],
    [
      'packages/core/src/services/fileHistoryService.ts',
      ['component', 'recovery'],
    ],
    [
      'packages/core/src/services/visionBridge/vision-bridge-service.ts',
      ['component', 'input', 'recovery'],
    ],
    [
      'packages/cli/src/ui/contexts/SessionContext.tsx',
      ['component', 'render', 'recovery'],
    ],
    ['packages/core/src/config/config.ts', lanes],
    ['packages/cli/src/llm.tsx', lanes],
    ['packages/cli/src/utils/tui-runtime.ts', lanes],
    ['packages/cli/src/utils/npm-runtime.ts', lanes],
    ['packages/cli/src/ui/opentui/opentui-assets.ts', lanes],
    ['scripts/tests/unrelated.test.js', ['component']],
    [
      'packages/core/src/tools/write-file.ts',
      ['component', 'recovery', 'integration'],
    ],
    [
      'packages/core/src/services/shellExecutionService.ts',
      ['component', 'integration'],
    ],
    [
      'packages/cli/src/config/extension-runtime-reload.ts',
      ['component', 'integration'],
    ],
    ['packages/cli/src/dualOutput/index.ts', ['component', 'integration']],
    [
      'packages/cli/src/ui/opentui/MemoryDialog.tsx',
      ['component', 'integration'],
    ],
    [
      'packages/cli/src/ui/opentui/dialogs-memory-status.tsx',
      ['component', 'integration'],
    ],
    [
      'packages/cli/src/ui/opentui/opentui-dialog-mount.tsx',
      ['component', 'integration'],
    ],
    [
      'packages/cli/src/ui/components/MemoryDialog.tsx',
      ['component', 'integration'],
    ],
    [
      'packages/cli/src/ui/hooks/useLaunchEditor.ts',
      ['component', 'input', 'integration'],
    ],
    [
      'packages/cli/src/ui/commands/memoryCommand.ts',
      ['component', 'integration'],
    ],
    ['packages/core/src/memory/paths.ts', ['component', 'integration']],
    [
      'packages/core/src/utils/memory-constants.ts',
      ['component', 'integration'],
    ],
    [
      'packages/core/src/utils/editor.ts',
      ['component', 'input', 'integration'],
    ],
    [
      'integration-tests/interactive/tui-memory-manager.test.ts',
      ['component', 'integration'],
    ],
    ['packages/core/src/core/coreToolScheduler.ts', lanes.slice(0, -1)],
    ['packages/core/src/core/client.ts', lanes.slice(0, -1)],
    ['packages/cli/src/ui/opentui/live-turn.ts', lanes.slice(0, -1)],
    ['packages/cli/src/ui/opentui/shared-model-round.ts', lanes.slice(0, -1)],
    ['packages/cli/src/ui/opentui/opentui-runtime.ts', lanes],
    ['pnpm-lock.yaml', lanes],
    ['packages/cli/package.json', lanes],
    ['scripts/tui-parity/component-parity.sh', lanes],
    ['integration-tests/test-helper.ts', lanes],
    ['.github/workflows/tui-parity.yml', lanes],
    ['docs/design/unrelated.md', []],
    ['packages/web-shell/client/App.tsx', []],
    ['packages/chrome-extension/package.json', []],
    ['packages/mobile-mcp/package.json', []],
    ['packages/qwen-live/build.mjs', []],
    ['integrations/external-context/package.json', []],
    ['integrations/external-context-mem0/package.json', []],
    ['integrations/test-failure-explorer/package.json', []],
    ['packages/desktop/package.json', []],
    ['packages/live-host/electron-builder.yml', []],
    ['packages/mobile-shell/build.gradle.kts', []],
    ['packages/sdk-java/client/pom.xml', []],
    ['packages/sdk-python/pyproject.toml', []],
    ['packages/zed-extension/extension.toml', []],
    ['packages/cua-driver/typescript/src/native-assets.ts', []],
    ['scripts/unrelated-maintenance.js', ['component']],
  ])(
    'selects mechanisms rather than blanket full acceptance for %s',
    async (filename, selected) => {
      if (!/unknown|unrelated|new-dependency/.test(filename)) {
        expect(existsSync(filename), filename).toBe(true);
      }
      const { outputs, core } = await impact([{ filename }]);
      expect(core.setFailed).not.toHaveBeenCalled();
      expect(outputs).toMatchObject(flags(selected));
      expect(condition(workflow.jobs.parity.if, outputs)).toBe(
        selected.includes('component'),
      );
      expect(condition(workflow.jobs.noflicker.if, outputs)).toBe(
        selected.some((lane) => ['render', 'recovery', 'full'].includes(lane)),
      );
      expect(condition(named('parity', 'Component parity').if, outputs)).toBe(
        selected.includes('component'),
      );
      expect(condition(named('parity', 'Bundle the product').if, outputs)).toBe(
        selected.some((lane) => lane !== 'component'),
      );
      expect(condition(named('parity', 'Three-leg product').if, outputs)).toBe(
        selected.includes('full'),
      );
      expect(condition(named('parity', 'Targeted product').if, outputs)).toBe(
        !selected.includes('full') &&
          selected.some((lane) => lane !== 'component'),
      );
      expect(
        condition(named('noflicker', 'OpenTUI no-flicker').if, outputs),
      ).toBe(selected.includes('render'));
      for (const prefix of ['Bundle the product', 'Cold checkpoint recovery']) {
        expect(condition(named('noflicker', prefix).if, outputs)).toBe(
          selected.includes('recovery'),
        );
      }
      if (selected.length === 0)
        expect(outputs.reason).toBe('Outside the TUI build/test closure');
      if (selected.length === 1)
        expect(outputs.reason).toContain(
          'maintainers should consider manual full',
        );
    },
  );

  // 【補足】リネームは新旧両方のパスで判定すること、そして PR 作成者が自由に決められるファイル名
  // （シェル注入や HTML を含みうる）をサマリーや reason にそのまま出さないこと（セキュリティ）を確認する。
  it('unions both rename paths and reports only fixed reasons, never untrusted path text', async () => {
    const filename = 'packages/unknown/$(touch injected)\n<script>.ts';
    const files = [
      {
        filename: 'packages/cli/src/ui/opentui/clipboard.ts',
        previous_filename: 'packages/core/src/services/sessionService.ts',
      },
      { filename },
    ];
    const { outputs, core } = await impact(files);
    expect((await impact([...files].reverse())).outputs).toMatchObject(
      flags(['component', 'input', 'recovery']),
    );
    expect(outputs).toMatchObject(flags(['component', 'input', 'recovery']));
    expect(JSON.stringify(core.summary.addTable.mock.calls)).not.toContain(
      filename,
    );
    expect(outputs.reason).not.toContain(filename);
  });

  // 【補足】API エラー時は分類ジョブを失敗させつつ、後続ジョブは全レーン（フル実行）で走ることを確認する。
  // 検証が抜け落ちる（＝何も走らない）より、多めに走る方を安全側とする設計。
  it('fails the classifier on API errors but routes all downstream full steps even without outputs', async () => {
    const { outputs, core } = await impact(
      [],
      0,
      'pull_request',
      new Error('API unavailable'),
    );
    expect(core.setFailed).toHaveBeenCalledOnce();
    expect(outputs).toMatchObject(flags(lanes));
    for (const values of [outputs, {}]) {
      for (const [job, prefixes] of [
        [
          'parity',
          ['Component parity', 'Bundle the product', 'Three-leg product'],
        ],
        [
          'noflicker',
          [
            'OpenTUI no-flicker',
            'Bundle the product',
            'Cold checkpoint recovery',
          ],
        ],
      ]) {
        expect(condition(workflow.jobs[job].if, values, 'failure')).toBe(true);
        for (const prefix of prefixes)
          expect(condition(named(job, prefix).if, values, 'failure')).toBe(
            true,
          );
      }
      expect(
        condition(named('parity', 'Targeted product').if, values, 'failure'),
      ).toBe(false);
    }
  });

  it.each(['schedule', 'workflow_dispatch'])(
    'runs all original source and installed acceptance on %s',
    async (event) => {
      const { outputs } = await impact([], 0, event);
      expect(outputs).toMatchObject(flags(lanes));
      expect(workflow.jobs.changes.if).toBeUndefined();
      for (const job of ['parity', 'noflicker', 'installed-npm']) {
        expect(
          condition(workflow.jobs[job].if, outputs, 'success', false, event),
        ).toBe(true);
      }
      expect(workflow.jobs['installed-distribution'].needs).toBe(
        'installed-npm',
      );
      for (const [job, prefix] of [
        ['parity', 'Three-leg product'],
        ['noflicker', 'Cold checkpoint recovery'],
        ['noflicker', 'OpenTUI no-flicker'],
      ]) {
        expect(
          condition(named(job, prefix).if, outputs, 'success', false, event),
        ).toBe(true);
      }
      expect(
        condition(
          named('parity', 'Targeted product').if,
          outputs,
          'success',
          false,
          event,
        ),
      ).toBe(false);
    },
  );

  // 【補足】ワークフローのステップの run スクリプトを bash で実際に実行する。npx を偽のシェル関数に置き換え、
  // 呼び出しごとに「ランタイム:レンダラー」と引数を出力させて記録する（FAIL_LEG に一致する脚では失敗させる）。
  // 戻り値の calls を見れば、どの脚でどのテストファイルが実行されたかが分かる。
  const runAcceptance = (step, outputs, failLeg = '') => {
    const root = mkdtempSync(join(tmpdir(), 'tui-workflow-test-'));
    mkdirSync(join(root, 'integration-tests'));
    try {
      const env = { ...process.env, RUNNER_TEMP: root, FAIL_LEG: failLeg };
      delete env.QWEN_E2E_RUNTIME;
      delete env.QWEN_E2E_RENDERER;
      for (const [key, expression] of Object.entries(step.env ?? {})) {
        const lane = expression.match(
          /^\$\{\{ needs\.changes\.outputs\.(\w+) \}\}$/,
        )?.[1];
        if (lane) env[key] = outputs[lane];
      }
      const result = spawnSync(
        'bash',
        [
          '-c',
          `npx() { printf '%s\\t' "\${QWEN_E2E_RUNTIME:-unset}:\${QWEN_E2E_RENDERER:-unset}" "$@"; printf '\\n'; [ "\${QWEN_E2E_RUNTIME:-unset}:\${QWEN_E2E_RENDERER:-unset}" != "$FAIL_LEG" ]; }\n${step.run}`,
        ],
        { cwd: root, env, encoding: 'utf8' },
      );
      expect(result.error).toBeUndefined();
      return {
        status: result.status,
        calls: result.stdout
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => line.trim().split('\t')),
      };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  // 【補足】レーン名 → そのレーンで実行する interactive テストファイル名（拡張子なし）の対応表。
  const groupFiles = {
    render: ['tui-migration', 'statusline-parity'],
    input: ['tui-input-ownership', 'tui-editor-parity', 'tui-clipboard-source'],
    recovery: ['tui-session-recovery'],
    integration: [
      'tui-foreground-shell',
      'tui-extension-acquisition',
      'tui-dual-output',
      'tui-memory-manager',
    ],
  };
  it.each(
    [
      ['render'],
      ['input'],
      ['recovery'],
      ['integration'],
      Object.keys(groupFiles),
    ].map((groups) => [groups]),
  )(
    'executes exactly the selected whole files for %j in all three serial legs',
    async (groups) => {
      const paths = {
        render: 'statusline-parity',
        input: 'tui-input-ownership',
        recovery: 'tui-session-recovery',
        integration: 'tui-dual-output',
      };
      const { outputs } = await impact(
        groups.map((group) => ({
          filename: `integration-tests/interactive/${paths[group]}.test.ts`,
        })),
      );
      const step = named('parity', 'Targeted product');
      expect(condition(step.if, outputs)).toBe(true);
      const { status, calls } = runAcceptance(step, outputs);
      expect(status).toBe(0);
      const expected = groups.flatMap((group) =>
        groupFiles[group].map((file) => `interactive/${file}.test.ts`),
      );
      for (const file of expected)
        expect(existsSync(`integration-tests/${file}`)).toBe(true);
      if (groups.includes('render')) {
        expect(calls.shift()).toEqual([
          'unset:unset',
          'vitest',
          'run',
          'renderer-matrix.test.ts',
          'interactive/interactive-session-viewport.test.ts',
          '--retry=0',
          '--maxWorkers=1',
          '--minWorkers=1',
          '--dangerouslyIgnoreUnhandledErrors=false',
        ]);
      }
      expect(calls).toEqual(
        ['node:ink', 'bun:ink', 'bun:opentui'].map((leg) => [
          leg,
          'vitest',
          'run',
          ...expected,
          '--retry=0',
          '--maxWorkers=1',
          '--minWorkers=1',
          '--dangerouslyIgnoreUnhandledErrors=false',
        ]),
      );
      expect(step.env.QWEN_TUI_ACCEPTANCE_OUT).toBe(
        named('parity', 'Three-leg product').env.QWEN_TUI_ACCEPTANCE_OUT,
      );
      expect(step['continue-on-error']).toBeUndefined();
    },
  );

  // 【補足】ある脚（例: node:ink）が失敗しても残りの脚は最後まで実行し、最終的な終了コードは失敗のまま保つことを確認する。
  it('keeps checkpoint separate and preserves failure after running the remaining serial legs', () => {
    const outputs = flags(['component', 'recovery']);
    const targeted = runAcceptance(
      named('parity', 'Targeted product'),
      outputs,
      'node:ink',
    );
    expect(targeted.status).toBe(1);
    expect(targeted.calls).toHaveLength(3);
    const checkpoint = runAcceptance(
      named('noflicker', 'Cold checkpoint recovery'),
      outputs,
      'bun:ink',
    );
    expect(checkpoint.status).toBe(1);
    expect(checkpoint.calls).toEqual(
      ['node:ink', 'bun:ink', 'bun:opentui'].map((leg) => [
        leg,
        'vitest',
        'run',
        'interactive/tui-checkpoint-restore.test.ts',
        '--retry=0',
        '--maxWorkers=1',
        '--minWorkers=1',
        '--dangerouslyIgnoreUnhandledErrors=false',
      ]),
    );
  });

  it('preserves the complete full matrix rather than replacing it with selected subsets', () => {
    const { status, calls } = runAcceptance(
      named('parity', 'Three-leg product'),
      flags(lanes),
    );
    expect(status).toBe(0);
    expect(calls).toHaveLength(4);
    expect(calls[0].slice(0, 5)).toEqual([
      'unset:unset',
      'vitest',
      'run',
      'renderer-matrix.test.ts',
      'interactive/interactive-session-viewport.test.ts',
    ]);
    const expectedFiles = Object.values(groupFiles)
      .flat()
      .map((file) => `interactive/${file}.test.ts`)
      .sort();
    expect(calls.slice(1).map((call) => call[0])).toEqual([
      'node:ink',
      'bun:ink',
      'bun:opentui',
    ]);
    for (const call of calls.slice(1)) {
      expect(call.filter((arg) => arg.endsWith('.test.ts')).sort()).toEqual(
        expectedFiles,
      );
      expect(call.slice(-4)).toEqual([
        '--retry=0',
        '--maxWorkers=1',
        '--minWorkers=1',
        '--dangerouslyIgnoreUnhandledErrors=false',
      ]);
    }
  });

  // 【補足】ランナーの信頼境界: 外部フォークからの PR は GitHub ホストランナー、メンバーや同一リポジトリからの PR は
  // セルフホスト（ecs-qwen）で動くことを runs-on 式の評価で確認する。分類ジョブはチェックアウトせず
  // （PR のコードを実行しない）github-script だけで動くことも確認する。
  it('preserves runner trust boundaries and the no-checkout classifier', () => {
    for (const job of ['changes', 'parity', 'noflicker']) {
      const routing = workflow.jobs[job]['runs-on'];
      expect(routing).toBe(workflow.jobs.parity['runs-on']);
      const evaluate = new Function(
        'github',
        'vars',
        'contains',
        'fromJSON',
        `return (${routing.slice(3, -2)});`,
      );
      for (const [association, sameRepo, disabled, expected] of [
        ['CONTRIBUTOR', false, 'false', ['ubuntu-latest']],
        ['MEMBER', false, 'false', ['self-hosted', 'linux', 'x64', 'ecs-qwen']],
        [
          'CONTRIBUTOR',
          true,
          'false',
          ['self-hosted', 'linux', 'x64', 'ecs-qwen'],
        ],
        ['OWNER', true, 'true', ['ubuntu-latest']],
      ]) {
        expect(
          evaluate(
            {
              repository: 'QwenLM/qwen-code',
              event_name: 'pull_request',
              event: {
                pull_request: {
                  author_association: association,
                  head: {
                    repo: {
                      full_name: sameRepo
                        ? 'QwenLM/qwen-code'
                        : 'fork/qwen-code',
                    },
                  },
                },
              },
            },
            { MAINTAINER_ECS_RUNNER_DISABLED: disabled },
            (values, value) => values.includes(value),
            JSON.parse,
          ),
        ).toEqual(expected);
      }
    }
    expect(workflow.jobs.changes.steps[0].uses).toMatch(
      /^actions\/github-script@/,
    );
    expect(workflow.jobs.changes.steps[0].run).toBeUndefined();
    expect(workflow.jobs.changes['timeout-minutes']).toBe(5);
    expect(workflow.jobs.noflicker['timeout-minutes']).toBe(30);
    expect(workflow.jobs.noflicker.env.QWEN_API_KEY).toBe(
      '${{ secrets.QWEN_API_KEY }}',
    );
    expect(Object.keys(workflow.jobs)).toEqual([
      'changes',
      'parity',
      'noflicker',
      'installed-npm',
      'installed-distribution',
    ]);
  });

  it('runs the foreground shell wholefile in all three product legs without retries', () => {
    const step = steps.find(
      (entry) =>
        entry.name ===
        'Three-leg product acceptance (Node+Ink, Bun+Ink, Bun+OpenTUI)',
    );
    expect(step.run).toContain('node:ink bun:ink bun:opentui');
    expect(step.run).toContain('interactive/tui-foreground-shell.test.ts');
    expect(step.run).toContain('--retry=0');
    expect(step.run).toContain('--dangerouslyIgnoreUnhandledErrors=false');
    expect(step.run).not.toContain(' -t ');
  });

  it('cancels superseded PRs while keeping dispatches independent', () => {
    expect(workflow.concurrency).toEqual({
      group:
        '${{ github.workflow }}-${{ github.event_name }}-${{ github.event.pull_request.number || github.run_id }}',
      'cancel-in-progress': "${{ github.event_name == 'pull_request' }}",
    });
  });

  it('skips Java service changes with accompanying design documentation', async () => {
    expect(
      await required([
        { filename: serverFile },
        { filename: 'docs/design/runtime.md' },
      ]),
    ).toBe(false);
  });

  it('skips Companion-only source changes and their tests', async () => {
    expect(
      await required([
        { filename: companionFile },
        {
          filename:
            'packages/vscode-ide-companion/src/services/settingsWriter.test.ts',
        },
      ]),
    ).toBe(false);
  });

  it('skips Web Shell-only changes but runs when CLI source rides along', async () => {
    expect(
      await required([
        { filename: 'packages/web-shell/client/App.tsx' },
        {
          filename: 'packages/web-shell/client/completions/slashCompletion.ts',
        },
      ]),
    ).toBe(false);
    expect(
      await required([
        { filename: 'packages/web-shell/client/App.tsx' },
        { filename: 'packages/cli/src/ui/App.tsx' },
      ]),
    ).toBe(true);
  });

  it('reports a policy exclusion instead of the no-impact default', async () => {
    const { outputs } = await impact([
      { filename: 'packages/cua-driver/typescript/src/native-assets.ts' },
    ]);
    expect(outputs.component).toBe('false');
    expect(outputs.reason).toBe('Outside the TUI build/test closure');
  });

  // Parse by value, not by literal spelling: a trailing comment or an
  // `!integrations/...` negation is lint-legal and must still be reconciled.
  // リテラルの綴りではなく値でパースする: 末尾コメントや `!integrations/...` の否定は lint 上も正当であり、
  // それでも突き合わせ（reconcile）できなければならない。
  // 【補足】excludedTrees は pnpm-workspace.yaml の packages から `!` で除外された（グロブ文字を含まない）ディレクトリを取り出す。
  const excludedTrees = (yamlText) =>
    parse(yamlText)
      .packages.filter((entry) => entry.startsWith('!'))
      .map((entry) => entry.slice(1))
      .filter((tree) => !/[*?[\]{}]/.test(tree));

  it('excludes every tree the pnpm workspace itself leaves out', async () => {
    const excluded = excludedTrees(readFileSync('pnpm-workspace.yaml', 'utf8'));
    expect([...excluded].sort()).toEqual([
      'packages/desktop',
      'packages/live-host',
      'packages/mobile-shell',
    ]);
    for (const tree of excluded) {
      const { outputs } = await impact([
        { filename: `${tree}/placeholder.ts` },
      ]);
      expect(outputs.component, tree).toBe('false');
      expect(outputs.reason, tree).toBe('Outside the TUI build/test closure');
    }
  });

  it('reconciles literal negations across YAML spellings and ignores globs', () => {
    expect(
      excludedTrees(
        [
          'packages:',
          "  - 'packages/*'",
          "  - '!packages/desktop' # promoted to its own release later",
          "  - '!integrations/generated-ui'",
          "  - '!**/fixtures/**'",
          "  - '!packages/fixture?'",
          "  - '!packages/[ab]'",
          "  - '!packages/{foo,bar}'",
          '',
        ].join('\n'),
      ),
    ).toEqual(['packages/desktop', 'integrations/generated-ui']);
  });

  it.each([
    'packages/cli/src/ui/App.tsx',
    'packages/vscode-ide-companion/package.json',
    'packages/vscode-ide-companion/esbuild.js',
    'packages/vscode-ide-companion/tsconfig.json',
    'packages/vscode-ide-companion/src-extra/index.ts',
    'packages/vscode-ide-companion/scripts/copy-bundled-cli.js',
    'packages/core/src/core/client.ts',
    'packages/channels/base/index.ts',
    'packages/web-templates/package.json',
    'packages/new-cli-dependency/index.ts',
    'packages/managed-agent-server-extra/index.ts',
    'integration-tests/interactive/tui-migration.test.ts',
    'scripts/copy_bundle_assets.js',
    'integrations/generated-ui/package.json',
    'patches/ink+7.0.3.patch',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'tsconfig.json',
    '.nvmrc',
    '.github/workflows/tui-parity.yml',
  ])('runs mixed PRs touching %s', async (filename) => {
    expect(
      await required([
        { filename: serverFile },
        { filename: companionFile },
        { filename },
      ]),
    ).toBe(true);
  });

  it.each([serverFile, companionFile])(
    'checks the source of a rename into %s',
    async (filename) => {
      expect(
        await required([
          {
            filename,
            previous_filename: 'packages/cli/src/index.ts',
          },
        ]),
      ).toBe(true);
    },
  );

  it.each([
    [
      'both ends in the Java service',
      serverFile,
      'packages/managed-agent-server/src/main/java/Old.java',
    ],
    [
      'both ends in a Companion source subtree',
      companionFile,
      'packages/vscode-ide-companion/src/services/oldWriter.ts',
    ],
    [
      // Reachable only inside a mixed PR: `on.pull_request.paths` has no
      // `docs/**` entry, so a docs-only PR never starts this workflow. The row
      // still earns its place — the arm must keep skipping a docs rename that
      // rides alongside package changes.
      //
      // 日本語
      // 混在した PR の中でしか到達しない: `on.pull_request.paths` に `docs/**` は無いので、docs だけの PR では
      // このワークフロー自体が始まらない。それでもこの行には意味がある —— パッケージの変更と一緒に入った
      // docs のリネームを、この分岐は引き続きスキップしなければならない。
      'both ends under docs/',
      'docs/design/runtime.md',
      'docs/design/old-runtime.md',
    ],
    [
      'both ends in the Web Shell',
      'packages/web-shell/client/App.tsx',
      'packages/web-shell/client/OldApp.tsx',
    ],
    [
      'both ends in the Chrome extension',
      'packages/chrome-extension/package.json',
      'packages/chrome-extension/old-package.json',
    ],
    [
      'both ends in mobile-mcp',
      'packages/mobile-mcp/package.json',
      'packages/mobile-mcp/old-package.json',
    ],
    [
      'both ends in qwen-live',
      'packages/qwen-live/build.mjs',
      'packages/qwen-live/old-build.mjs',
    ],
    [
      'both ends in external-context',
      'integrations/external-context/package.json',
      'integrations/external-context/old-package.json',
    ],
    [
      'both ends in external-context-mem0',
      'integrations/external-context-mem0/package.json',
      'integrations/external-context-mem0/old-package.json',
    ],
    [
      'both ends in test-failure-explorer',
      'integrations/test-failure-explorer/package.json',
      'integrations/test-failure-explorer/old-package.json',
    ],
    [
      'both ends in the workspace-excluded desktop tree',
      'packages/desktop/package.json',
      'packages/desktop/old-package.json',
    ],
    [
      'both ends in the workspace-excluded live-host tree',
      'packages/live-host/electron-builder.yml',
      'packages/live-host/old-electron-builder.yml',
    ],
    [
      'both ends in the workspace-excluded mobile-shell tree',
      'packages/mobile-shell/build.gradle.kts',
      'packages/mobile-shell/old-build.gradle.kts',
    ],
    [
      'both ends in the CUA driver tree',
      'packages/cua-driver/typescript/src/native-assets.ts',
      'packages/cua-driver/typescript/src/old-native-assets.ts',
    ],
  ])(
    'still skips a rename with %s',
    async (_label, filename, previousFilename) => {
      // Pins the negative arm: `previous_filename` present, but itself
      // unrelated. Without it, weakening that arm to a presence check keeps
      // the suite green while re-running both gates on any unrelated
      // restructure. Every excluded subtree needs its own row: a mutation
      // confined to the arm (narrowing it to one prefix) leaves the shared
      // `unrelated()` predicate and every single-file case green.
      //
      // 日本語
      // 否定側の分岐を固定する: `previous_filename` はあるが、それ自体も無関係なパス。これが無いと、その分岐を
      // 「存在するかどうか」だけの判定に弱めてもスイートは緑のまま、無関係な再構成のたびに両方のゲートが再実行されてしまう。
      // 除外対象のサブツリーごとに 1 行ずつ必要: 分岐だけに限られた変更（1 つの接頭辞に絞るなど）では、
      // 共有の `unrelated()` 述語と単一ファイルのケースはすべて緑のままになるため。
      expect(
        await required([{ filename, previous_filename: previousFilename }]),
      ).toBe(false);
    },
  );

  it('uses files beyond the first API page and fails visibly on incomplete diffs', async () => {
    const files = Array.from({ length: 101 }, () => ({ filename: serverFile }));
    expect(
      await required([...files, { filename: 'packages/cli/src/index.ts' }]),
    ).toBe(true);
    for (const [entries, count] of [
      [files, 102],
      [files, null],
      [Array.from({ length: 3000 }, () => ({ filename: serverFile })), 3000],
    ]) {
      const result = await impact(entries, count);
      expect(result.core.setFailed).toHaveBeenCalledOnce();
      expect(result.outputs.full).toBe('true');
    }
  });

  it('always runs manual dispatches without querying PR files', async () => {
    expect(await required([], 0, 'workflow_dispatch')).toBe(true);
  });

  it('retains named checks and runs them when impact detection fails', () => {
    expect(workflow.jobs.changes.permissions).toEqual({
      'pull-requests': 'read',
    });
    for (const key of [
      'component',
      'render',
      'input',
      'recovery',
      'integration',
      'full',
      'reason',
    ]) {
      expect(workflow.jobs.changes.outputs[key]).toBe(
        '${{ steps.changes.outputs.' + key + ' }}',
      );
    }
    expect(workflow.jobs.changes['continue-on-error']).toBeUndefined();
    expect(workflow.jobs.changes.steps[0]['continue-on-error']).toBeUndefined();
    expect(workflow.jobs.changes.steps).toHaveLength(1);
    for (const job of [workflow.jobs.parity, workflow.jobs.noflicker]) {
      expect(job.needs).toBe('changes');
      for (const result of ['failure', 'skipped', 'cancelled']) {
        expect(condition(job.if, {}, result)).toBe(true);
      }
      expect(condition(job.if, {}, 'success', true)).toBe(false);
      expect(job.steps.find((step) => step.name === 'Build cli').run).toBe(
        'npm run build -- --cli-only',
      );
    }
    expect(workflow.jobs.parity.name).toBe(
      'TUI parity snapshots (ink vs opentui)',
    );
    expect(workflow.jobs.noflicker.name).toBe('OpenTUI no-flicker gate');
  });

  it('watches shared build inputs and retains all package dependencies', () => {
    // Exact set, not arrayContaining: a floor still passes when a later PR
    // drops a trigger, and the three entries it hides are load-bearing —
    // esbuild.config.js drives the bundle step, package.json drives the
    // --cli-only filter, tui-parity.yml is this workflow's own self-trigger.
    //
    // 日本語
    // arrayContaining ではなく完全一致の集合で比較する: 下限だけの比較だと、後の PR がトリガーを 1 つ消しても通ってしまう。
    // そして隠れてしまう 3 つのエントリは重要な役割を担う —— esbuild.config.js はバンドル手順を、package.json は
    // --cli-only フィルターを決め、tui-parity.yml はこのワークフロー自身を起動するトリガーである。
    expect([...workflow.on.pull_request.paths].sort()).toEqual(
      [
        '.github/actions/**',
        '.github/scripts/**',
        '.github/workflows/tui-parity.yml',
        '.npmrc',
        '.nvmrc',
        'esbuild.config.js',
        'integration-tests/**',
        'integrations/**',
        'package.json',
        'packages/**',
        'patches/**',
        'pnpm-lock.yaml',
        'pnpm-workspace.yaml',
        'scripts/**',
        'tsconfig.json',
      ].sort(),
    );
    expect(
      workflow.on.pull_request.paths.some((path) => path.startsWith('!')),
    ).toBe(false);
  });

  it('budgets cold setup and all three serial product acceptance legs', () => {
    expect(workflow.jobs.parity['timeout-minutes']).toBe(60);
  });

  it('treats unhandled errors as acceptance failures on every runner', () => {
    const product = steps.find((step) =>
      step.name?.startsWith('Three-leg product acceptance'),
    );
    const commands = product.run
      .split('\n')
      .filter((line) => line.includes('npx vitest run'));
    expect(commands).toHaveLength(2);
    for (const command of commands) {
      expect(command).toContain('--dangerouslyIgnoreUnhandledErrors=false');
    }
  });

  it('runs durable session recovery in every runtime leg', () => {
    const product = steps.find((step) =>
      step.name?.startsWith('Three-leg product acceptance'),
    );
    expect(product.run).toMatch(/for leg in node:ink bun:ink bun:opentui; do/);
    const runtimeLoop = product.run.match(
      /for leg[^\n]*; do([\s\S]*?)\n\s*done/,
    );
    expect(runtimeLoop).not.toBeNull();
    const commands = runtimeLoop[1]
      .split('\n')
      .filter((line) => line.includes('npx vitest run'));
    expect(commands).toHaveLength(1);
    expect(commands[0].split(/\s+/)).toContain(
      'interactive/tui-session-recovery.test.ts',
    );
    expect(
      existsSync('integration-tests/interactive/tui-session-recovery.test.ts'),
    ).toBe(true);
    expect(commands[0].split(/\s+/)).toContain(
      'interactive/tui-extension-acquisition.test.ts',
    );
    expect(
      existsSync(
        'integration-tests/interactive/tui-extension-acquisition.test.ts',
      ),
    ).toBe(true);
  });

  it('keeps fresh evidence retrievable when the same head is rerun', () => {
    const upload = steps.find(
      (step) => step.name === 'Upload product acceptance evidence',
    );
    const product = steps.find((step) =>
      step.name?.startsWith('Three-leg product acceptance'),
    );
    expect(upload.if).toContain('always()');
    expect(upload.with.name).toContain('github.event.pull_request.head.sha');
    expect(upload.with.name).toContain('${{ github.run_attempt }}');
    const artifactName = (attempt) =>
      upload.with.name.replace('${{ github.run_attempt }}', String(attempt));
    expect(artifactName(1)).not.toBe(artifactName(2));
    expect(upload.with.path.replace(/\/$/, '')).toBe(
      product.env.QWEN_TUI_ACCEPTANCE_OUT,
    );
  });
});

// 【補足】e2e.yml（メインの E2E ワークフロー）と run-e2e-tests.sh / build_sandbox.js の形を固定するテスト群。
// 多くのテストは過去の CI 障害（コメント中の run 番号・issue 番号）の再発防止として追加されている。
describe('e2e workflow', () => {
  const workflow = readFileSync('.github/workflows/e2e.yml', 'utf8');
  const e2eRunScript = readFileSync('.github/scripts/run-e2e-tests.sh', 'utf8');
  const buildSandboxScript = readFileSync('scripts/build_sandbox.js', 'utf8');
  const yml = parse(workflow);

  it('never cancels in-progress runs on main', () => {
    // A full run takes ~40min while merges land every ~18min, so cancelling on
    // every merge starved the suite — over 100 push runs, 67 were cancelled and
    // only 25 ever reported. Runs on main must finish; dev branches still cancel
    // superseded runs. A future simplification back to `event_name == 'push'`
    // would silently reintroduce the starvation, so the guard is asserted.
    //
    // 日本語
    // フル実行は約 40 分かかる一方、マージは約 18 分ごとに入るため、マージのたびにキャンセルするとスイートが
    // 飢餓状態になった —— 100 回超の push 実行のうち 67 回がキャンセルされ、結果を報告できたのは 25 回だけだった。
    // main での実行は最後まで完了させ、開発ブランチでは古くなった実行を引き続きキャンセルする。
    // 将来 `event_name == 'push'` に単純化し直すと、この飢餓状態が黙って再発するので、ガードをアサーションで固定する。
    const cancel = yml.concurrency['cancel-in-progress'];
    expect(cancel).toContain(
      "github.event_name == 'push' && github.ref_name != 'main'",
    );
  });

  it('scopes main pushes by SHA and other events by ref', () => {
    expect(yml.concurrency.group.trim()).toBe(
      "${{ github.workflow }}-${{ github.event_name }}-${{ github.event_name == 'push' && github.ref == 'refs/heads/main' && github.sha || github.head_ref || github.ref_name }}",
    );
  });

  it('isolates child-process-heavy suites from the three parallel forks', () => {
    const linuxJob = yml.jobs['e2e-test-linux'];
    const runStep = linuxJob.steps.find(
      (step) => step.name === 'Run E2E tests',
    );

    expect(linuxJob.strategy.matrix.shard).toEqual(['1/1']);
    expect(runStep.run).toContain('.github/scripts/run-e2e-tests.sh');
    expect(e2eRunScript).toContain(
      'npx cross-env QWEN_E2E_RENDERER=ink QWEN_SANDBOX=docker vitest run --root ./integration-tests "$@"',
    );
    expect(e2eRunScript).toContain(
      'QWEN_E2E_RENDERER=ink npm run test:integration:sandbox:none -- "$@"',
    );
    expect(
      e2eRunScript.match(/--exclude '\*\*\/qwen-serve-routes\.test\.ts'/g),
    ).toHaveLength(1);
    expect(
      e2eRunScript.match(
        /--exclude '\*\*\/cli\/qwen-serve-liveness-grace\.test\.ts'/g,
      ),
    ).toHaveLength(1);
    expect(
      e2eRunScript.match(/--exclude '\*\*\/sdk-typescript\/\*\*'/g),
    ).toHaveLength(1);
    expect(e2eRunScript).toContain(
      'run_vitest sdk-typescript cli/qwen-serve-routes.test.ts cli/qwen-serve-liveness-grace.test.ts --poolOptions.forks.maxForks=1',
    );
    expect(e2eRunScript).not.toContain('--poolOptions.forks.singleFork');
    // The arrangement is load-bearing: the batch must run first and the
    // isolated suites second, joined by `&&` with no other command between
    // or after. Counts and substrings are order- and backgrounding-blind;
    // the pattern tolerates formatting-only rewrites (continuations, comment
    // lines, trailing spaces) so a benign edit cannot turn CI red.
    //
    // 日本語
    // この並びには重要な意味がある: バッチを先に、隔離スイートを後に実行し、間にも後にも他のコマンドを挟まず
    // `&&` でつなぐこと。個数や部分文字列のチェックでは順序やバックグラウンド実行を見分けられない。
    // パターンは書式だけの書き換え（行継続、コメント行、末尾空白）は許容するので、無害な編集で CI が赤になることはない。
    expect(e2eRunScript).toMatch(
      /run_vitest "\$\{bulk_args\[@\]\}"[ \t]*&&[ \t]*\\?\n?(?:[ \t]*#[^\n]*\n)*[ \t]*run_vitest sdk-typescript cli\/qwen-serve-routes\.test\.ts cli\/qwen-serve-liveness-grace\.test\.ts --poolOptions\.forks\.maxForks=1[ \t]*\n\}/,
    );
    // Text pins never touch the tree: renaming the file or directory these
    // filters name silently returns the suites to the three-fork batch.
    // 文字列のピンは実ファイルツリーには触れない: これらのフィルターが指すファイルやディレクトリをリネームすると、
    // 該当スイートが黙って 3 フォークのバッチに戻ってしまう。（だから下で existsSync による実在確認も行う）
    expect(existsSync('integration-tests/cli/qwen-serve-routes.test.ts')).toBe(
      true,
    );
    expect(
      existsSync('integration-tests/cli/qwen-serve-liveness-grace.test.ts'),
    ).toBe(true);
    expect(existsSync('integration-tests/sdk-typescript')).toBe(true);
    expect(existsSync('integration-tests/channel-plugin.test.ts')).toBe(true);
    expect(
      existsSync('integration-tests/chat-transcript-document.test.ts'),
    ).toBe(true);
    expect(
      existsSync('integration-tests/interactive/cron-interactive.test.ts'),
    ).toBe(true);
    // existsSync pins the directory's name, not its contents: suites moved
    // out of it would rejoin the three-fork batch through the dead exclude,
    // while vitest silently ignores a positional filter that matches nothing
    // as long as a sibling filter still matches.
    //
    // 日本語
    // existsSync が固定するのはディレクトリの名前であって中身ではない: そこから移動したスイートは、
    // 効かなくなった除外指定を通じて 3 フォークのバッチに戻ってしまう。一方 vitest は、兄弟のフィルターが
    // 何かに一致している限り、何にも一致しない位置引数のフィルターを黙って無視する。
    expect(
      readdirSync('integration-tests/sdk-typescript').some((file) =>
        file.endsWith('.test.ts'),
      ),
    ).toBe(true);
  });

  // 【補足】エージェントループの実装切り替え（current / unified / kernel）を夜間に比較実行する matrix の検証。
  describe('agent-loop legs (#17045)', () => {
    // The nightly signal each surface's default change waits on: a Linux
    // sandbox:none leg and an OpenTUI leg with the shared loop on, and the
    // same two legs with both switches on (the event-bus kernel). Pushes
    // keep the current loop only. These pins evaluate the workflow's actual
    // matrix and env expressions — a substring pin would pass on a leg that
    // exists but wires the wrong switch.
    //
    // 日本語
    // 各機能の既定値切り替えが待っている夜間のシグナル: Linux の sandbox:none の脚と OpenTUI の脚で共有ループを
    // 有効にしたもの、そして同じ 2 つの脚で両方のスイッチを有効にしたもの（イベントバスのカーネル）。push では
    // 現行のループだけを動かす。これらのピンはワークフローの実際の matrix 式と env 式を評価する ——
    // 部分文字列のピンだと、脚は存在するが間違ったスイッチを配線している場合でも通ってしまう。
    // 【補足】arms の 'current' / 'unified' / 'kernel' はエージェントループ（LLM 呼び出しとツール実行を回す中心処理）の実装の種類。
    const jobs = ['e2e-test-linux', 'e2e-interactive-opentui'];
    const runStepName = {
      'e2e-test-linux': 'Run E2E tests',
      'e2e-interactive-opentui': 'Run interactive E2E tests (OpenTUI)',
    };
    const arms = ['current', 'unified', 'kernel'];
    const stripExpression = (raw) => String(raw).trim().slice(3, -2).trim();
    // Like the macOS shard guard below: an unmodeled term must throw, not
    // evaluate as undefined — a leg that wires an unmodeled github.* / matrix
    // term would otherwise pass these pins while running the wrong switch.
    //
    // 日本語
    // 下の macOS シャードのガードと同様: モデル化していない項は undefined として評価せず例外にしなければならない ——
    // さもないと、モデル化していない github.* / matrix の項を配線した脚が、間違ったスイッチで動きながらこれらのピンを通過してしまう。
    // 【補足】strict は Proxy（プロパティアクセスを横取りする仕組み）で、存在しないプロパティを読むと例外を投げる。
    const strict = (value) =>
      value && typeof value === 'object'
        ? new Proxy(value, {
            get(target, prop) {
              if (typeof prop === 'symbol' || prop in target)
                return strict(target[prop]);
              throw new Error(
                `agent-loop expression carries an unmodeled term: ${String(prop)}`,
              );
            },
          })
        : value;
    const evalExpression = (expression, context) =>
      new Function(
        ...Object.keys(context),
        // GitHub expressions allow hyphenated property names
        // (matrix.agent-loop); JavaScript reads that as subtraction.
        // GitHub の式はハイフン入りのプロパティ名（matrix.agent-loop）を許すが、JavaScript では引き算として読まれてしまう。
        // 【補足】そのため正規表現で `matrix['agent-loop']` のブラケット記法に書き換えてから評価する。
        `return (${expression.replace(/(\w+)\.([\w-]*-[\w-]*)/g, "$1['$2']")});`,
      )(...Object.values(context).map(strict));
    const agentLoopValues = (job, eventName) =>
      evalExpression(
        stripExpression(yml.jobs[job].strategy.matrix['agent-loop']),
        { github: { event_name: eventName }, fromJSON: JSON.parse },
      );
    const switchEnv = (job, arm) => {
      const step = yml.jobs[job].steps.find(
        (candidate) => candidate.name === runStepName[job],
      );
      return [
        'QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP',
        'QWEN_CODE_ENABLE_EVENT_BUS_AGENT_LOOP',
      ].map((key) =>
        evalExpression(stripExpression(step.env[key]), {
          matrix: { 'agent-loop': arm },
        }),
      );
    };

    it.each(jobs)('%s runs only the current loop on push', (job) => {
      expect(agentLoopValues(job, 'push')).toEqual(['current']);
    });

    it.each(jobs)(
      '%s runs all three loop arms on schedule and dispatch',
      (job) => {
        for (const eventName of ['schedule', 'workflow_dispatch']) {
          expect(agentLoopValues(job, eventName), eventName).toEqual(arms);
        }
      },
    );

    it('keeps both jobs on the identical matrix expression', () => {
      // One expression, two jobs: a divergence would let one surface's
      // nightly signal accrue on arms the other never runs.
      // 1 つの式を 2 つのジョブで使う: 食い違うと、ある機能の夜間シグナルが、もう一方では動かない arm で集計されてしまう。
      expect(String(yml.jobs[jobs[0]].strategy.matrix['agent-loop'])).toBe(
        String(yml.jobs[jobs[1]].strategy.matrix['agent-loop']),
      );
    });

    it('excludes both switch legs from the docker sandbox', () => {
      expect(yml.jobs['e2e-test-linux'].strategy.matrix.exclude).toEqual([
        { sandbox: 'sandbox:docker', 'agent-loop': 'unified' },
        { sandbox: 'sandbox:docker', 'agent-loop': 'kernel' },
      ]);
    });

    it.each(jobs)('%s never cancels a sibling loop arm', (job) => {
      expect(yml.jobs[job].strategy['fail-fast']).toBe(false);
    });

    it.each(jobs)('%s wires the switches per arm', (job) => {
      expect(switchEnv(job, 'current')).toEqual(['0', '0']);
      expect(switchEnv(job, 'unified')).toEqual(['1', '0']);
      expect(switchEnv(job, 'kernel')).toEqual(['1', '1']);
    });

    it.each(jobs)('%s names each leg after its loop', (job) => {
      const name = (arm) =>
        String(yml.jobs[job].name).replace(
          /\$\{\{(.*?)\}\}/g,
          (_, expression) =>
            evalExpression(expression.trim(), {
              matrix: {
                sandbox: 'sandbox:none',
                shard: '1/1',
                'agent-loop': arm,
              },
            }),
        );
      expect(name('current')).not.toContain('unified agent loop');
      expect(name('current')).not.toContain('event-bus kernel');
      expect(name('unified')).toContain(' - unified agent loop');
      expect(name('kernel')).toContain(' - event-bus kernel');
    });

    it('keeps the OpenTUI leg on the opentui renderer in every arm', () => {
      // The matrix adds loop arms, not renderer arms: a leg that silently
      // fell back to ink would pass as a false OpenTUI signal.
      // matrix が追加するのはループの arm であってレンダラーの arm ではない: 黙って ink にフォールバックした脚は、
      // 偽の OpenTUI シグナルとして通ってしまう。
      const step = yml.jobs['e2e-interactive-opentui'].steps.find(
        (candidate) =>
          candidate.name === runStepName['e2e-interactive-opentui'],
      );
      expect(step.run).toContain('QWEN_E2E_RENDERER=opentui');
    });
  });

  // 【補足】Docker サンドボックスイメージの準備: 共有 Docker ホスト上でのロック制御、イメージの再利用、
  // apt ミラーの自動選択、古いイメージの掃除などを検証する。
  describe('sandbox image preparation', () => {
    const steps = yml.jobs['e2e-test-linux'].steps;
    const setupStep = steps.find((step) => step.name === 'Set up Docker');
    const runStep = steps.find((step) => step.name === 'Run E2E tests');

    it('does not create one Buildx builder per self-hosted shard', () => {
      expect(setupStep.if).toContain("runner.environment == 'github-hosted'");
    });

    it('serializes image preparation on the shared Docker host', () => {
      expect(e2eRunScript).toContain(
        'docker-sandbox-build-e2e-${GITHUB_SHA}.lock',
      );
      expect(e2eRunScript).toContain('flock --wait 1800 8');
      expect(e2eRunScript).toContain(
        'exec 9>"${HOME}/.cache/qwen-code-ci/docker-sandbox-daemon.lock"',
      );
      expect(e2eRunScript).toContain('flock --shared --wait 1800 9');
      expect(e2eRunScript).toContain(
        'exec 7>"${HOME}/.cache/qwen-code-ci/docker-sandbox-build.lock"',
      );
      expect(e2eRunScript).toContain('flock --wait 1800 7');
      expect(e2eRunScript).toContain(
        'if [ "$RUNNER_ENVIRONMENT" = \'self-hosted\' ]',
      );
    });

    it('limits image cleanup to less than the build-lock wait', () => {
      const pruneMatch = e2eRunScript
        .replace(/\\\r?\n/g, '')
        .match(
          /^[ \t]*timeout[ \t]+(?:(?:-[ks][ \t]*|--(?:kill-after|signal)(?:=|[ \t]+))\S+[ \t]+)*(\d+)([smhd]?)[ \t]+docker[ \t]+image[ \t]+prune\b/m,
        );
      expect(
        pruneMatch,
        'Expected a timeout on docker image prune',
      ).not.toBeNull();

      const unitSeconds = { s: 1, m: 60, h: 3600, d: 86400 };
      const pruneSeconds =
        Number(pruneMatch[1]) * unitSeconds[pruneMatch[2] || 's'];
      const lockWaitSeconds = Number(
        e2eRunScript.match(/flock --wait (\d+) 7/)?.[1],
      );

      expect(pruneSeconds).toBeGreaterThan(0);
      expect(pruneSeconds).toBeLessThan(lockWaitSeconds);
    });

    it('reuses a commit-qualified image', () => {
      expect(runStep.env.BUILD_SANDBOX_FLAGS).toContain(
        'org.qwen-code.ci.sandbox=true',
      );
      expect(e2eRunScript).toContain('sandboxImageUri")-e2e-${GITHUB_SHA}"');
      expect(e2eRunScript).toContain('docker image inspect "$sandbox_image"');
    });

    it('pins each shard to the prepared image ID', () => {
      expect(e2eRunScript).toContain("docker image inspect --format '{{.Id}}'");
      expect(e2eRunScript).toContain(
        'export QWEN_SANDBOX_IMAGE="$sandbox_image_id"',
      );
    });

    it('probes the apt mirror instead of pinning a region', () => {
      // #16214: deb.debian.org serves this pool at MB/s from Hong Kong and
      // 11-45 kB/s from the mainland hosts, where the two apt layers then
      // outlast the job's execution cap. So neither a single mirror nor a
      // host-name map is correct — the build probes and overrides only on a
      // clear win, which leaves healthy hosts on the built-in source. The
      // probe lives in a shared script so the release docker lane (#16271)
      // selects the same source; the VPC intranet mirror bypasses the capped
      // public egress (the maven script's rationale) and, unreachable off-VPC,
      // measures 0 and loses — no host map needed.
      //
      // 日本語
      // #16214: deb.debian.org はこのプールに対し、香港からは MB/s で配信するが、中国本土のホストからは 11〜45 kB/s しか出ず、
      // そこでは 2 つの apt レイヤーがジョブの実行上限時間を超えてしまう。したがって単一のミラーもホスト名ごとの対応表も正しくない ——
      // ビルドは計測（probe）を行い、明確に速い場合にだけ上書きするので、健全なホストは組み込みのソースのままになる。
      // プローブは共有スクリプトに置かれ、リリース用 docker レーン（#16271）も同じソースを選ぶ。VPC 内部ミラーは
      // 帯域制限のある公開出口（egress）を迂回し（maven スクリプトと同じ理由）、VPC 外からは到達できないので 0 と計測されて負ける
      // —— ホストの対応表は不要である。
      const aptProbeScript = readFileSync(
        '.github/scripts/apt-mirror-probe.sh',
        'utf8',
      );
      // Pin the candidate loop itself, not a substring: the mirrors are also
      // named in the comments, so a toContain would survive removing a
      // candidate from the actual `for` list.
      //
      // 日本語
      // 部分文字列ではなく候補ループそのものを固定する: ミラー名はコメントにも書かれているので、toContain だと
      // 実際の `for` リストから候補を消しても通ってしまう。
      expect(aptProbeScript).toMatch(
        /for mirror in mirrors\.cloud\.aliyuncs\.com mirrors\.aliyun\.com mirrors\.tuna\.tsinghua\.edu\.cn; do/,
      );
      expect(aptProbeScript).toContain('--build-arg APT_MIRROR=');
      // Both stages need the ARG: a stage cannot inherit an ARG declared
      // before its own FROM, so one declaration per stage is the contract.
      // Counting (not toMatch) catches deleting either one — R1-1 witnessed
      // the runtime-stage removal surviving a single-match assertion.
      //
      // 日本語
      // 両方のステージに ARG が必要: ステージは自分の FROM より前に宣言された ARG を継承できないので、
      // ステージごとに 1 つ宣言するのが約束である。toMatch ではなく個数を数えることで、どちらかの削除を検出する ——
      // R1-1 では、ランタイムステージ側の削除が 1 件一致のアサーションをすり抜けるのが確認された。
      expect(
        readFileSync('Dockerfile', 'utf8').match(/^ARG APT_MIRROR=$/gm),
      ).toHaveLength(2);

      // The E2E leg sources the shared probe and applies it before the build
      // consumes the flag, otherwise the mirror is decided after the layer it
      // was meant to speed up. Match the source statement, not a substring —
      // the shellcheck directive above it also names the file.
      //
      // 日本語
      // E2E の脚は共有プローブを source し、ビルドがフラグを使う前に適用する。そうしないと、高速化したかった
      // レイヤーの後でミラーが決まってしまう。部分文字列ではなく source 文に一致させる ——
      // その上の shellcheck ディレクティブもファイル名を含んでいるため。
      expect(e2eRunScript).toMatch(/^source .*apt-mirror-probe\.sh"$/m);
      const applyIndex = e2eRunScript.indexOf('apply_apt_mirror');
      expect(applyIndex).toBeGreaterThan(-1);
      expect(e2eRunScript.indexOf('if ! build_image;')).toBeGreaterThan(
        applyIndex,
      );
      // Two gates hold the override back, both on the mirror side: an absolute
      // floor (no "slow vs slower" override) and a 4x factor (a genuinely fast
      // default — the Hong Kong hosts — keeps its source). The literals are
      // pinned, not just the names: a 10x mutation of the floor flips the
      // both-slow shape onto a still-slow mirror. \b, not toContain, so the
      // 10x-up mutation 'fast_mirror=10000000' cannot satisfy the pin.
      //
      // 日本語
      // 上書きを抑える 2 つのゲートがあり、どちらもミラー側の条件である: 絶対的な下限（「遅い vs もっと遅い」では
      // 上書きしない）と 4 倍という比率（本当に速い既定のソース —— 香港のホスト —— はそのソースを保つ）。
      // 名前だけでなくリテラルの値も固定する: 下限を 10 倍にする変更では、両方遅い状況でまだ遅いミラーに切り替わってしまう。
      // toContain ではなく \b を使うので、10 倍に上げた 'fast_mirror=10000000' はピンを満たせない。
      expect(aptProbeScript).toMatch(/fast_mirror=1000000\b/);
      expect(aptProbeScript).toMatch(/-gt "\$\{fast_mirror\}" \]/);
      expect(aptProbeScript).toMatch(/-gt \$\(\(default_rate \* 4\)\)/);
      // There must be NO "default looks healthy" gate: the mainland paths are
      // bimodal, so a short probe of the default cannot veto the override
      // (#16214 recurrence on hz4-2, run 41743539611). Pin its absence.
      //
      // 日本語
      // 「既定のソースが健全に見える」というゲートがあってはならない: 中国本土の経路は二峰性（速いときと遅いときがある）なので、
      // 既定ソースの短い計測で上書きを拒否してはいけない（hz4-2、実行 41743539611 での #16214 の再発）。その不在を固定する。
      expect(aptProbeScript).not.toContain('slow_default');
      // The probe must bypass host proxy env vars because `docker build`
      // containers do not inherit them; measuring deb.debian.org through a
      // host egress proxy hides direct-path throttling inside the build.
      //
      // 日本語
      // `docker build` のコンテナはホストのプロキシ環境変数を継承しないので、プローブもそれを迂回しなければならない。
      // ホストの出口プロキシ経由で deb.debian.org を計測すると、ビルド内の直接経路で起きる帯域制限が見えなくなる。
      expect(aptProbeScript).toMatch(/reply="\$\(curl[^\n]*--noproxy '\*'/);
      // The measurements have to reach the log, or the next slow build is
      // another manual investigation.
      // 計測値はログに残さなければならない。そうしないと、次に遅いビルドが起きたときにまた手作業の調査になる。
      expect(aptProbeScript).toContain('apt probe:');
    });

    it.skipIf(process.platform === 'win32')(
      'bypasses host proxy env vars when probing apt mirrors',
      async () => {
        const execFileAsync = promisify(execFile);
        let targetHits = 0;
        let proxyHits = 0;
        const payload = Buffer.alloc(4096, 0x61);
        const listen = (server) =>
          new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, '127.0.0.1', () => resolve(server.address().port));
          });
        const close = (server) => {
          if (!server.listening) {
            return Promise.resolve();
          }
          return new Promise((resolve) => {
            server.closeAllConnections?.();
            server.close(() => resolve());
          });
        };

        const targetServer = createServer((req, res) => {
          if (
            req.url === '/debian/dists/bookworm/main/binary-arm64/Packages.gz'
          ) {
            targetHits += 1;
            res.writeHead(206, {
              'Content-Length': String(payload.length),
              Connection: 'close',
            });
            res.end(payload);
            return;
          }
          res.writeHead(404, { Connection: 'close' });
          res.end();
        });
        const proxyServer = createServer((_req, res) => {
          proxyHits += 1;
          res.writeHead(206, {
            'Content-Length': String(payload.length),
            Connection: 'close',
          });
          res.end(payload);
        });

        try {
          const [targetPort, proxyPort] = await Promise.all([
            listen(targetServer),
            listen(proxyServer),
          ]);
          const proxyUrl = `http://127.0.0.1:${proxyPort}`;
          const { stdout } = await execFileAsync(
            'bash',
            [
              '-ec',
              'source .github/scripts/apt-mirror-probe.sh; apt_mirror_probe_rate "$1"',
              '_',
              `127.0.0.1:${targetPort}`,
            ],
            {
              env: {
                ...process.env,
                HTTP_PROXY: proxyUrl,
                http_proxy: proxyUrl,
                ALL_PROXY: proxyUrl,
                all_proxy: proxyUrl,
                NO_PROXY: 'example.invalid',
                no_proxy: 'example.invalid',
              },
              encoding: 'utf8',
              timeout: 15_000,
            },
          );
          expect(Number(stdout.trim())).toBeGreaterThan(0);
          expect(targetHits).toBe(1);
          expect(proxyHits).toBe(0);
        } finally {
          await Promise.all([close(targetServer), close(proxyServer)]);
        }
      },
    );

    it('keeps one bounded retry without pruning the shared daemon', () => {
      expect(e2eRunScript.match(/build_image/g)).toHaveLength(3);
      expect(e2eRunScript).toContain(
        'npm run build:sandbox -- -s --no-prune -i "$sandbox_image"',
      );
      expect(buildSandboxScript).toContain(".option('prune'");
      expect(buildSandboxScript).toContain('if (argv.prune)');
    });

    it('keeps the Docker build environment', () => {
      expect(runStep.env.QWEN_SANDBOX).toContain("'docker'");
      expect(runStep.env.VERBOSE).toBe('true');
      // The two matrix legs have to pin opposite arms. An empty value means
      // "no override" and would let both legs follow the
      // `experimental.unifiedAgentLoop` default, so the scheduled signal that
      // gates the default flip would report green while comparing nothing.
      //
      // 日本語
      // 2 つの matrix の脚は反対の arm を固定しなければならない。空の値は「上書きなし」を意味し、
      // 両方の脚が `experimental.unifiedAgentLoop` の既定値に従ってしまう。すると既定値切り替えを判断する
      // 定期実行のシグナルは、何も比較していないのに緑を報告することになる。
      expect(runStep.env.QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP).toContain("'0'");
    });

    it('reaps only the sandbox containers owned by its matrix job', () => {
      const owner =
        '${{ github.run_id }}-${{ github.run_attempt }}-${{ matrix.shard }}';
      const cleanupStep = steps.find(
        (step) => step.name === 'Remove job-owned E2E containers',
      );

      expect(yml.jobs['e2e-test-linux'].env.E2E_CONTAINER_OWNER).toBe(owner);
      expect(runStep.env.SANDBOX_FLAGS).toContain(
        'org.qwen-code.ci.owner=${E2E_CONTAINER_OWNER}',
      );
      expect(e2eRunScript).toContain('trap cleanup_e2e_job EXIT');
      expect(e2eRunScript).toContain("trap 'exit 1' INT TERM");
      expect(e2eRunScript).toContain(
        '--filter "label=org.qwen-code.ci.owner=${E2E_CONTAINER_OWNER}"',
      );
      expect(cleanupStep.if).toContain('always()');
      expect(cleanupStep.run).toContain(
        '--filter "label=org.qwen-code.ci.owner=${E2E_CONTAINER_OWNER}"',
      );
      expect(cleanupStep.run).toContain('docker rm -f > /dev/null || true');
      expect(cleanupStep.run.match(/docker ps -aq/g)).toHaveLength(2);
      expect(cleanupStep.run).toContain('E2E containers remain');
    });

    it('never waits on a lock another run holds through its tests', () => {
      // Run 33637097713 lost two Docker shards to the #10605 protocol on one
      // host: shard 1/3 held the per-commit coordinator lock and polled 30
      // minutes for an exclusive daemon lock that a shard of run 33638984513
      // kept shared through its whole test phase, then shard 2/3 timed out
      // behind the coordinator lock shard 1/3 was still holding. Image
      // preparation may only ever wait on locks bounded by a build.
      //
      // 日本語
      // 実行 33637097713 では、#10605 のプロトコルにより 1 台のホスト上で Docker シャードを 2 つ失った:
      // シャード 1/3 はコミットごとのコーディネーターロックを保持したまま、実行 33638984513 のシャードがテスト期間中
      // ずっと共有で保持していたデーモンの排他ロックを 30 分ポーリングし、続いてシャード 2/3 が、1/3 がまだ保持していた
      // コーディネーターロックの後ろでタイムアウトした。イメージ準備は、ビルドで期限が区切られたロックしか待ってはならない。
      const sharedIndex = e2eRunScript.indexOf('flock --shared --wait 1800 9');
      const buildLockIndex = e2eRunScript.indexOf('flock --wait 1800 7');
      const releaseIndex = e2eRunScript.indexOf('flock --unlock 7');
      const testIndex = e2eRunScript.indexOf('vitest run');
      expect(sharedIndex).toBeGreaterThanOrEqual(0);
      expect(buildLockIndex).toBeGreaterThan(sharedIndex);
      expect(releaseIndex).toBeGreaterThan(buildLockIndex);
      expect(testIndex).toBeGreaterThan(releaseIndex);
      expect(e2eRunScript).not.toContain('acquire_daemon_write_lock');
      expect(e2eRunScript).not.toContain('flock --unlock 9');
      expect(e2eRunScript).not.toContain('flock --nonblock 9');
      expect(
        yml.jobs['e2e-test-linux'].strategy['max-parallel'],
      ).toBeUndefined();
    });

    it('closes the lock descriptors in every child process', () => {
      // A flock lives on the open file description, so a descendant that
      // inherits the descriptor and outlives its job keeps holding the lock
      // on the host. This shell keeps its own copy of the descriptor, so
      // closing it in children costs nothing.
      //
      // 日本語
      // flock はオープンファイル記述（open file description）に紐づくので、記述子を継承してジョブより長生きした子孫プロセスは
      // ホスト上でロックを持ち続けてしまう。このシェル自身は記述子のコピーを持っているので、子プロセス側で閉じても困らない。
      // 【補足】シェルの `9>&-` のような記述が、子プロセスに渡すファイル記述子 9 を閉じる指定。
      expect(e2eRunScript).toContain('-i "$sandbox_image" 7>&- 8>&- 9>&-');
      expect(e2eRunScript).toContain(
        'vitest run --root ./integration-tests "$@" 9>&-',
      );
      expect(e2eRunScript).toContain('exec 7>&-');
      expect(e2eRunScript).toContain('exec 8>&-');
      const cleanupStep = steps.find(
        (step) => step.name === 'Prune dangling docker images',
      );
      expect(cleanupStep.run).toContain("--filter 'until=24h' 9>&-");
    });
  });

  // 【補足】sandbox:none シャードの 1 回限りの再試行と、ジョブ残り時間による再試行可否判定の「形」を固定する。
  describe('sandbox:none shard retry', () => {
    // Runs 33293739505, 33302550436 and 33317457036 each failed the
    // sandbox:none leg at the 'Run E2E tests' step with zero vitest FAIL
    // lines — an all-green shard exiting red under shared-host pressure,
    // with sibling shards of the same runs green and the shard green on
    // re-run. The bounded retry absorbs one such transient death; a
    // deterministic test failure fails both attempts and keeps the job red.
    //
    // 日本語
    // 実行 33293739505、33302550436、33317457036 はいずれも、sandbox:none の脚の 'Run E2E tests' ステップで
    // vitest の FAIL 行が 0 件のまま失敗した —— 共有ホストの負荷の下で、全テスト緑のシャードが赤で終了した。
    // 同じ実行の兄弟シャードは緑で、そのシャードも再実行では緑だった。上限付きの再試行はこうした一時的な死を 1 回だけ吸収し、
    // 決定的なテスト失敗は 2 回とも失敗してジョブを赤のままにする。
    // 【補足】ここでは run-e2e-tests.sh とワークフローの「形」を固定し、実際の bash 上の挙動は e2e-shard-retry.test.js が検証する。
    const steps = yml.jobs['e2e-test-linux'].steps;
    const runStep = steps.find((step) => step.name === 'Run E2E tests');
    const epochStep = steps.find(
      (step) => step.name === 'Record job start epoch',
    );

    it('records the job start epoch before the expensive setup steps', () => {
      // The retry gate budgets against the whole 60-minute job; an epoch
      // recorded at the test step would hide ~30 minutes of setup spend.
      // 再試行のゲートは 60 分のジョブ全体を予算として計算する。テストステップの時点で時刻を記録すると、
      // 約 30 分のセットアップ時間が見えなくなってしまう。
      expect(epochStep.run).toContain(
        'echo "E2E_JOB_START_EPOCH=$(date +%s)" >> "${GITHUB_ENV}"',
      );
      expect(steps.indexOf(epochStep)).toBeLessThan(
        steps.indexOf(
          steps.find((step) => step.name === 'Install dependencies'),
        ),
      );
      // An `if:` here would skip the record on one leg, where the gate's
      // ${E2E_JOB_START_EPOCH:-0} fallback then always takes the ::error::
      // branch and the retry never fires on the leg it exists for.
      //
      // 日本語
      // ここに `if:` があると一方の脚で記録がスキップされ、そこではゲートの ${E2E_JOB_START_EPOCH:-0} フォールバックにより
      // 常に ::error:: 側の分岐に入るため、再試行が本来必要な脚で一度も発動しなくなる。
      expect(epochStep.if).toBeUndefined();
    });

    it('wraps the sandbox:none shard command in a retryable function', () => {
      expect(e2eRunScript).toContain('run_shard() {');
    });

    it('retries the full shard command, shard and excludes included', () => {
      expect(e2eRunScript).toContain('run_vitest "${bulk_args[@]}"');
      expect(e2eRunScript).toContain('--poolOptions.forks.maxForks=3');
      expect(e2eRunScript).toContain('--shard="$shard"');
    });

    it('retries the sandbox:none shard exactly once', () => {
      expect(e2eRunScript).toContain('run_shard || {');
      // Definition + first attempt + one retry: the second attempt's exit
      // status is the step's, and a third attempt would burn pool time for
      // nothing.
      //
      // 日本語
      // 関数定義 + 1 回目 + 再試行 1 回: 2 回目の終了ステータスがステップの結果になる。3 回目はプールの時間を無駄に使うだけである。
      const retryBranch = e2eRunScript.slice(
        e2eRunScript.lastIndexOf('if [ "$sandbox" = \'sandbox:docker\' ]'),
      );
      expect(retryBranch.match(/run_shard/g)).toHaveLength(3);
      // End-anchored scope: the retry is the group's last command and the
      // group is the script's last statement. A retry moved outside the
      // `|| { ... }` would run unconditionally, re-running green shards too.
      //
      // 日本語
      // 末尾に固定した範囲: 再試行はグループ内の最後のコマンドで、グループはスクリプトの最後の文である。
      // 再試行が `|| { ... }` の外へ移動すると無条件に実行され、緑のシャードまで再実行してしまう。
      expect(e2eRunScript).toMatch(/run_shard\s*\n\s*\}\s*\n\s*fi\s*$/);
    });

    it('gates the retry on the remaining job budget', () => {
      // The retried run_shard is reachable only behind an elapsed-time check
      // that exits the step when the job cannot fit another shard. Shape
      // only — bash itself witnesses the execution semantics in
      // e2e-shard-retry.test.js.
      //
      // 日本語
      // 再試行の run_shard は、ジョブにもう 1 シャード分の時間が残っていなければステップを終了させる経過時間チェックの
      // 後ろでしか到達できない。ここで見るのは形だけ —— 実行時の意味は e2e-shard-retry.test.js で bash 自身が確かめる。
      const group = e2eRunScript.slice(e2eRunScript.indexOf('run_shard || {'));
      expect(group).toMatch(/elapsed[\s\S]*exit 1[\s\S]*run_shard\s*\n\s*\}/);
    });

    it('pins the job timeout the budget-gate arithmetic is built on', () => {
      // The 2100s threshold is 3600s minus a 25-minute reserve; the 3600s
      // comes from this timeout. Editing one without the other mis-budgets
      // the retry in both directions with every other witness green.
      //
      // 日本語
      // 2100 秒のしきい値は 3600 秒から 25 分の予備を引いた値で、その 3600 秒はこのタイムアウトから来ている。
      // 一方だけを編集すると、他の検証はすべて緑のまま、再試行の予算がどちらかの方向に狂う。
      expect(yml.jobs['e2e-test-linux']['timeout-minutes']).toBe(60);
    });

    it('keeps the run step red when the shard stays red', () => {
      // continue-on-error sits above the script exit code that every other
      // witness observes: with it, two failing attempts still report green.
      // Pin both levels — a job-level key computes the job conclusion green
      // whatever the run step exits. The sandbox-image build step's
      // deliberate step-level key and isolated-nightly's deliberate job-level
      // key stay untouched — this pins the run step and e2e-test-linux only.
      //
      // 日本語
      // continue-on-error は、他のすべての検証が観測するスクリプトの終了コードより上の層にある: これがあると、
      // 2 回失敗しても緑と報告される。両方の層を固定する —— ジョブレベルのキーは、run ステップの終了コードに関係なく
      // ジョブの結論を緑にする。サンドボックスイメージのビルドステップにある意図的なステップレベルのキーと、
      // isolated-nightly にある意図的なジョブレベルのキーはそのまま —— ここで固定するのは run ステップと e2e-test-linux だけ。
      expect(runStep['continue-on-error']).toBeUndefined();
      expect(yml.jobs['e2e-test-linux']['continue-on-error']).toBeUndefined();
    });

    it('passes the matrix sandbox and shard to the runner script', () => {
      expect(runStep.run).toBe(
        "exec bash .github/scripts/run-e2e-tests.sh '${{ matrix.sandbox }}' '${{ matrix.shard }}'",
      );
    });

    it('does not retry the docker leg', () => {
      const dockerBranch = e2eRunScript
        .slice(
          e2eRunScript.lastIndexOf('if [ "$sandbox" = \'sandbox:docker\' ]'),
        )
        .split('\nelse\n', 1)[0];
      expect(dockerBranch.match(/run_shard/g)).toHaveLength(1);
    });
  });

  // 【補足】macOS ランナーは枠が少ないため、main への push ではシャード数を 1 に減らす設定の検証。
  describe('macOS lane capacity', () => {
    const macosJob = () => yml.jobs['e2e-test-macos'];

    it('runs a single macOS shard on main pushes, two everywhere else', () => {
      // macos-latest is the org-level bottleneck measured on #15052: two
      // shards per main push serialized in the scarce regime, so the run
      // ended with five green legs and a verdict lost to a slot-starved
      // second shard. One unsharded leg keeps full coverage at the same
      // runner-minute cost while halving slot acquisitions per main push.
      //
      // 日本語
      // macos-latest は #15052 で計測された組織全体のボトルネックである: main への push ごとの 2 シャードが
      // 枠の少ない状況で直列化し、実行は 5 つの脚が緑のまま、枠を得られなかった 2 つ目のシャードのせいで判定が失われた。
      // シャード分割しない 1 つの脚なら、同じランナー時間のコストで全範囲をカバーしつつ、main への push ごとの枠の確保回数を半減できる。
      const shard = macosJob().strategy.matrix.shard;
      const matrixFor = (eventName, refName) => {
        if (Array.isArray(shard)) return shard;
        const expression = String(shard)
          .replace(/^\$\{\{\s*/, '')
          .replace(/\s*\}\}$/, '')
          .replace(/github\.event_name/g, JSON.stringify(eventName))
          .replace(/github\.ref_name/g, JSON.stringify(refName));
        // Anything this guard does not model must throw, not evaluate as
        // undefined — the failure is the contract, not a guess.
        // このガードがモデル化していないものはすべて undefined と評価せず例外にしなければならない ——
        // 失敗することこそが約束であり、推測で進めてはならない。
        if (/github\.|\?[^:]/.test(expression)) {
          throw new Error(
            `macOS shard matrix carries an unmodeled term: ${expression}`,
          );
        }
        return new Function('fromJSON', `return (${expression});`)(
          JSON.parse.bind(JSON),
        );
      };
      expect(matrixFor('push', 'main')).toEqual(['1/1']);
      expect(matrixFor('push', 'feat/e2e/example')).toEqual(['1/2', '2/2']);
      expect(matrixFor('schedule', 'main')).toEqual(['1/2', '2/2']);
      expect(matrixFor('workflow_dispatch', 'main')).toEqual(['1/2', '2/2']);
    });

    it('keeps the macOS variant on macos-latest with the same shard plumbing', () => {
      // Unsharding changes matrix cardinality only: the runner label, the
      // fork gate, and the vitest --shard plumbing stay exactly as pinned
      // elsewhere, so the suite the leg runs is identical.
      //
      // 日本語
      // シャード分割をやめても変わるのは matrix の要素数だけ: ランナーのラベル、フォークのゲート、vitest の --shard の
      // 受け渡しは他所で固定したとおりのままなので、その脚が実行するスイートは同一である。
      expect(macosJob()['runs-on']).toBe('macos-latest');
      const runStep = macosJob().steps.find((step) =>
        String(step.run ?? '').includes('--shard='),
      );
      expect(runStep.run).toContain('--shard="${{ matrix.shard }}"');
    });
  });

  // 【補足】root 所有のまま残った Docker ロックディレクトリの所有権をランナーユーザーへ戻す処理の検証。
  describe('docker lock cache ownership heal', () => {
    // Run 35054004633 (#11990) failed exactly the two steps that open
    // ~/.cache/qwen-code-ci/docker-sandbox-daemon.lock — 'Run E2E tests'
    // (via run-e2e-tests.sh) and 'Prune dangling docker images' — while
    // the container-runtime preflight passed. Run 35039618620 (#11973)
    // showed why: `exec 9>` on that lock fails with EACCES when a
    // root-owned leftover sits in the runner's home, and both steps die
    // on the same file. The workspace heal only chowns $GITHUB_WORKSPACE;
    // the lock directory lives outside it, so the heal must reach it too.
    //
    // 日本語
    // 実行 35054004633（#11990）は、~/.cache/qwen-code-ci/docker-sandbox-daemon.lock を開く 2 つのステップ ——
    // 'Run E2E tests'（run-e2e-tests.sh 経由）と 'Prune dangling docker images' —— だけがちょうど失敗し、
    // コンテナランタイムの事前チェックは通っていた。実行 35039618620（#11973）がその理由を示した:
    // root 所有の残骸がランナーのホームにあると、そのロックに対する `exec 9>` が EACCES で失敗し、両ステップが同じファイルで落ちる。
    // ワークスペースの修復（heal）は $GITHUB_WORKSPACE しか chown しないが、ロックのディレクトリはその外にあるので、
    // 修復はそこにも及ばなければならない。
    const steps = yml.jobs['e2e-test-linux'].steps;
    const heal = steps.find(
      (step) => step.name === 'Restore workspace ownership',
    );

    it('chowns the host-side docker lock directory back to the runner', () => {
      expect(heal).toBeDefined();
      expect(heal.run).toContain('[ -d "${HOME}/.cache/qwen-code-ci" ]');
      // The whole fallback chain as one contiguous pin: each half alone
      // contains the short pin, so dropping `-R` from the unprivileged
      // attempt or dropping the `sudo -n` fallback leaves a substring pin
      // green while the heal dies on the pool.
      //
      // 日本語
      // フォールバックの連鎖全体を 1 つの連続したピンにする: それぞれの半分だけでも短いピンを含むので、
      // 非特権での試行から `-R` を落としたり `sudo -n` のフォールバックを落としたりしても、部分文字列のピンは緑のまま、
      // プール上では修復が失敗してしまう。
      expect(heal.run).toContain(
        'chown -R "$RUNNER_UID:$RUNNER_GID" "${HOME}/.cache/qwen-code-ci" 2>/dev/null || sudo -n chown -R "$RUNNER_UID:$RUNNER_GID" "${HOME}/.cache/qwen-code-ci"',
      );
    });

    it('heals before any step opens the daemon lock', () => {
      const names = steps.map((step) => step.name);
      expect(names.indexOf('Restore workspace ownership')).toBeLessThan(
        names.indexOf('Run E2E tests'),
      );
      expect(names.indexOf('Restore workspace ownership')).toBeLessThan(
        names.indexOf('Prune dangling docker images'),
      );
    });
  });

  // 【補足】ディスク残量が下限を割っていたら早期に失敗させるゲート（check-disk-floor.sh）の配置の検証。
  describe('disk floor gate', () => {
    // The E2E lane's slice of #10035 (#12764): run 36241138248 lost the
    // sandbox:none leg when the saturated pool host's runner worker died on
    // ENOSPC writing its own diag log — no failed step, no test result, one
    // per-commit issue. ci.yml has gated its heavy jobs on
    // check-disk-floor.sh since #10035 and the release lane since #11972;
    // the pool-routed E2E leg went without. The gate fails the job fast
    // with a DISKFLOOR sample naming the runner, and a re-run lands on an
    // instance with headroom.
    //
    // 日本語
    // #10035 のうち E2E レーンに関する部分（#12764）: 実行 36241138248 では、飽和したプールホストのランナーワーカーが
    // 自身の診断ログを書く際に ENOSPC（ディスク容量不足）で死に、sandbox:none の脚を失った —— 失敗したステップもテスト結果もなく、
    // コミットごとの issue が 1 件立っただけだった。ci.yml は #10035 以降、リリースレーンは #11972 以降、
    // 重いジョブを check-disk-floor.sh でゲートしてきたが、プールに振り分けられる E2E の脚にはそれが無かった。
    // このゲートはランナー名入りの DISKFLOOR サンプルを出してジョブを素早く失敗させ、再実行は空きのあるインスタンスに着地する。
    const steps = yml.jobs['e2e-test-linux'].steps;
    const names = steps.map((step) => step.name);
    const gateIndex = names.indexOf('Disk floor gate (self-hosted)');

    it('gates the pool-routed Linux leg on a disk floor before its install', () => {
      expect(gateIndex).toBeGreaterThanOrEqual(0);
      const gate = steps[gateIndex];
      expect(gate.if).toBe("${{ runner.environment == 'self-hosted' }}");
      // The same direct call as ci.yml: this workflow only ever runs the
      // pushed or current ref, so unlike the release lane the script always
      // exists in the checkout and needs no presence guard.
      //
      // 日本語
      // ci.yml と同じ直接呼び出し: このワークフローは push された ref か現在の ref しか実行しないので、
      // リリースレーンと違ってスクリプトは常にチェックアウト内に存在し、存在確認のガードは不要である。
      expect(gate.run).toBe(
        'bash .github/scripts/check-disk-floor.sh "${GITHUB_WORKSPACE}" "${RUNNER_TEMP:-/tmp}"',
      );
      const checkoutIndex = steps.findIndex((step) =>
        String(step.uses ?? '').includes('actions/checkout'),
      );
      // The script rides the checkout, so the gate can only stand between
      // it and the install that turns a near-full disk into a dead runner.
      // スクリプトはチェックアウトに乗ってくるので、ゲートを置けるのはチェックアウトと、
      // ほぼ満杯のディスクを死んだランナーに変えてしまうインストールとの間だけである。
      expect(gateIndex).toBeGreaterThan(checkoutIndex);
      expect(gateIndex).toBeLessThan(names.indexOf('Install dependencies'));
    });

    it('keeps the self-hosted contract on every pool-routed job', () => {
      // A new pool-routed leg without the gate reddens here instead of on a
      // saturated host; the hosted legs stay ungated on fresh VMs. The same
      // holds for the Node preflight (nodejs.org may be unreachable through
      // the pool's egress proxy) and the ownership heal (docker shards leave
      // root-owned files on the runners).
      //
      // 日本語
      // ゲートの無いプール向けの脚が新しく追加されると、飽和したホスト上ではなくここで赤になる。
      // GitHub ホストの脚は新しい VM で動くのでゲート不要。Node の事前チェック（プールの出口プロキシ経由では nodejs.org に
      // 到達できないことがある）と所有権の修復（docker のシャードはランナー上に root 所有のファイルを残す）についても同様。
      const poolJobs = Object.entries(yml.jobs).filter(([, job]) =>
        String(job['runs-on'] ?? '').includes('ecs-qwen'),
      );
      expect(poolJobs.map(([id]) => id)).toEqual([
        'build',
        'e2e-test-linux',
        'e2e-interactive-opentui',
      ]);
      // Keep the build aligned with the leg, and pin the workspace fallback
      // chains below so editing both copies cannot silently remove them.
      // ビルドを脚と揃えておき、下のワークスペースのフォールバック連鎖も固定する。両方のコピーを編集しても、
      // 黙って削除されることがないようにするため。
      const pinnedHeal = yml.jobs['e2e-test-linux'].steps.find(
        (step) => step.name === 'Restore workspace ownership',
      );
      for (const [id, job] of poolJobs) {
        const steps = job.steps ?? [];
        const names = steps.map((step) => step.name);
        const checkoutIndex = steps.findIndex((step) =>
          String(step.uses ?? '').includes('actions/checkout'),
        );
        const installIndex = names.indexOf('Install dependencies');
        // Presence alone is not the contract: the heal must precede
        // checkout, the gate must sit between checkout and install, and the
        // preflight must be the pool's own action — a reordered or
        // re-pointed step fails here instead of on a runner.
        //
        // 日本語
        // 存在するだけでは約束を満たさない: 修復はチェックアウトより前、ゲートはチェックアウトとインストールの間、
        // 事前チェックはプール専用のアクションでなければならない —— 順序を変えたり別の参照先に向けたりしたステップは、
        // ランナー上ではなくここで失敗する。
        const heal = steps.find(
          (step) => step.name === 'Restore workspace ownership',
        );
        expect(heal?.if, id).toBe("${{ runner.environment == 'self-hosted' }}");
        expect(names.indexOf('Restore workspace ownership'), id).toBeLessThan(
          checkoutIndex,
        );
        const gate = steps.find(
          (step) => step.name === 'Disk floor gate (self-hosted)',
        );
        expect(gate, id).toBeDefined();
        const gateIndex = names.indexOf('Disk floor gate (self-hosted)');
        expect(gateIndex, id).toBeGreaterThan(checkoutIndex);
        expect(gateIndex, id).toBeLessThan(installIndex);
        const poolNode = steps.find(
          (step) => step.name === 'Use pre-installed Node.js (self-hosted)',
        );
        expect(poolNode?.uses, id).toBe('./.github/actions/self-hosted-node');
        const hostedNode = steps.find(
          (step) =>
            typeof step.name === 'string' &&
            step.name.startsWith('Set up Node.js'),
        );
        expect(hostedNode?.if, id).toBe(
          "${{ runner.environment == 'github-hosted' }}",
        );
        const npmCacheIndex = names.indexOf(
          'Configure persistent npm cache (self-hosted)',
        );
        // Presence alone is not the contract here either: below the install it
        // exports NPM_CONFIG_CACHE after npm has already picked a cache, so
        // the pool re-downloads through the slow egress this step avoids, and
        // without the `if:` the hosted lane points npm at a directory no cache
        // step ever restores.
        //
        // 日本語
        // ここでも存在するだけでは約束を満たさない: インストールより下にあると、npm がすでにキャッシュを選んだ後で
        // NPM_CONFIG_CACHE を export することになり、プールはこのステップが避けたい遅い出口経由で再ダウンロードしてしまう。
        // また `if:` が無いと、GitHub ホストのレーンは、どのキャッシュステップも復元しないディレクトリを npm に指定してしまう。
        expect(npmCacheIndex, id).toBeGreaterThanOrEqual(0);
        expect(npmCacheIndex, id).toBeLessThan(installIndex);
        expect(steps[npmCacheIndex]?.if, id).toBe(
          "${{ runner.environment == 'self-hosted' }}",
        );
        expect(steps[npmCacheIndex]?.run, id).toContain(
          'cache_dir="${HOME}/.cache/qwen-code/npm"',
        );
        expect(steps[npmCacheIndex]?.run, id).toContain(
          'echo "NPM_CONFIG_CACHE=${cache_dir}" >> "${GITHUB_ENV}"',
        );
        expect(heal?.run, id).toBe(pinnedHeal?.run);
        expect(heal?.run, id).toContain(
          'chown -R "$RUNNER_UID:$RUNNER_GID" "$GITHUB_WORKSPACE" 2>/dev/null || sudo -n chown -R "$RUNNER_UID:$RUNNER_GID" "$GITHUB_WORKSPACE"',
        );
        expect(heal?.run, id).toContain(
          'chmod -R u+rwX "$GITHUB_WORKSPACE" 2>/dev/null || sudo -n chmod -R u+rwX "$GITHUB_WORKSPACE"',
        );
      }
    });
  });

  // 【補足】ビルド成果物のダウンロード（とその再試行）に時間上限を設ける設定の検証。
  describe('artifact download time-boxing', () => {
    // #12132: each leg downloads the shared archive twice — once, and again
    // from the retry that only fires when the first attempt failed. Only the
    // first attempt was time-boxed, so a stalling retry held its runner with
    // no ceiling at all, and two legs had no job-level ceiling either.
    //
    // 日本語
    // #12132: 各脚は共有アーカイブを 2 回ダウンロードする —— 1 回目と、1 回目が失敗したときだけ動く再試行。
    // 時間制限が付いていたのは 1 回目だけだったので、止まった再試行は上限なしにランナーを占有し続け、
    // さらに 2 つの脚にはジョブレベルの上限も無かった。
    const legs = [
      'e2e-test-linux',
      'e2e-test-macos',
      'e2e-interactive-opentui',
      'isolated-nightly',
    ];
    const downloads = (leg) =>
      yml.jobs[leg].steps.filter((step) =>
        String(step.name).startsWith('Download build artifact'),
      );

    it('caps every artifact-consuming leg at the job level', () => {
      // 60 is the ceiling e2e-test-linux and e2e-interactive-opentui already
      // carried; the other two legs consume the same archive on the same
      // runners, so they get that budget instead of a new number.
      //
      // 日本語
      // 60 は e2e-test-linux と e2e-interactive-opentui がすでに持っていた上限。他の 2 つの脚も同じランナーで
      // 同じアーカイブを使うので、新しい数値ではなく同じ予算にする。
      for (const leg of legs) {
        expect(yml.jobs[leg]['timeout-minutes'], leg).toBe(60);
      }
    });

    it('time-boxes the retry as tightly as the first attempt', () => {
      // 10 is the value every first-attempt download already pins. Without it
      // the retry — the step that exists precisely because the first attempt
      // misbehaved — was the only unbounded step in the download leg.
      //
      // 日本語
      // 10 は 1 回目のダウンロードがすでに固定している値。これが無いと、再試行 —— まさに 1 回目がおかしくなったときのために
      // 存在するステップ —— が、ダウンロードの脚で唯一上限の無いステップになっていた。
      for (const leg of legs) {
        const steps = downloads(leg);
        expect(
          steps.map((step) => step.name),
          leg,
        ).toEqual([
          'Download build artifact',
          'Download build artifact (retry)',
        ]);
        for (const step of steps) {
          expect(step['timeout-minutes'], `${leg}/${step.name}`).toBe(10);
        }
      }
    });

    it('keeps the retry step red when the retry itself fails', () => {
      // The first attempt's continue-on-error is what makes the retry
      // reachable. Copying it onto the retry would leave a stalled download
      // invisible: the leg would go on to unpack a missing archive and report
      // a failure with the wrong cause.
      //
      // 日本語
      // 1 回目の continue-on-error があるからこそ再試行に到達できる。それを再試行にもコピーすると、止まったダウンロードが
      // 見えなくなる: 脚はそのまま存在しないアーカイブを展開しにいき、間違った原因の失敗を報告してしまう。
      for (const leg of legs) {
        const retry = downloads(leg)[1];
        expect(retry.name, leg).toBe('Download build artifact (retry)');
        expect(retry['continue-on-error']).toBeUndefined();
      }
    });

    it('leaves the already-landed ceilings where they are', () => {
      // Regression guard. `build` produces the archive on a 30-minute budget
      // while the legs consume it on 60, and 60 is also the number the
      // shard-retry budget gate in run-e2e-tests.sh takes its 25-minute
      // reserve out of. A later pass that "unifies" these values would move
      // either the producer's ceiling or the retry arithmetic with every
      // other witness green.
      //
      // 日本語
      // 回帰防止。`build` は 30 分の予算でアーカイブを作り、脚は 60 分の予算でそれを使う。そして 60 は、
      // run-e2e-tests.sh のシャード再試行の予算ゲートが 25 分の予備を差し引く元の数値でもある。
      // 後の作業でこれらの値を「統一」すると、他の検証はすべて緑のまま、作る側の上限か再試行の計算のどちらかが動いてしまう。
      expect(yml.jobs.build['timeout-minutes']).toBe(30);
      expect(yml.jobs['e2e-test-linux']['timeout-minutes']).toBe(60);
      expect(yml.jobs['e2e-interactive-opentui']['timeout-minutes']).toBe(60);
      for (const leg of legs) {
        const first = downloads(leg)[0];
        expect(first['timeout-minutes'], leg).toBe(10);
        expect(first['continue-on-error'], leg).toBe(true);
      }
    });
  });

  // 【補足】ビルドを 1 回だけ行い、各テスト脚はその成果物アーカイブを展開して使う構成の検証。
  describe('one build for every leg', () => {
    // Each leg used to build and bundle on its own runner — 4–8 minutes on a
    // hosted VM, 10–17 on a busy pool host, eleven times per run. The `build`
    // job does it once and the legs unpack its archive; these pins keep a leg
    // from quietly growing its own build back.
    //
    // 日本語
    // 以前は各脚が自分のランナーでビルドとバンドルをしていた —— ホスト型 VM で 4〜8 分、混雑したプールホストで 10〜17 分、
    // それを 1 回の実行で 11 回。今は `build` ジョブが 1 回だけ行い、脚はそのアーカイブを展開する。
    // これらのピンは、脚がこっそり自前のビルドを復活させるのを防ぐ。
    const build = yml.jobs.build;
    const legs = [
      'e2e-test-linux',
      'e2e-test-macos',
      'e2e-interactive-opentui',
      'isolated-nightly',
    ];

    it("builds once, sharing the legs' pool-first runner routing", () => {
      expect(build.needs).toBeUndefined();
      // Hosted ubuntu jobs queued for hours while the pool idled
      // (2026-10-28), so the build rides the exact routing expression every
      // other pool job uses instead of pinning a hosted-only label.
      //
      // 日本語
      // GitHub ホストの ubuntu ジョブがプールの空いている間に何時間も待たされた（2026-10-28）ので、ビルドは
      // ホスト専用ラベルに固定せず、他のプールジョブと全く同じルーティング式に乗る。
      expect(build['runs-on']).toBe(yml.jobs['e2e-test-linux']['runs-on']);
      expect(String(build['runs-on'])).toContain('ecs-qwen');
      const names = build.steps.map((step) => step.name);
      expect(names).toContain('Build project');
      expect(names).toContain('Bundle CLI for E2E tests');
      const pack = build.steps.find(
        (step) => step.name === 'Pack build outputs',
      );
      expect(pack.run).toContain('.github/scripts/e2e-build-pack.sh');
      // The same "the install must not build" premise as on the legs: without
      // it the install runs prepare (a full build and bundle) and the explicit
      // build steps below then do it a second time on the critical path.
      //
      // 日本語
      // 脚と同じ「インストールでビルドしてはならない」という前提: これが無いとインストールが prepare（フルビルドとバンドル）を
      // 実行し、下の明示的なビルドステップがクリティカルパス上で同じことをもう一度行ってしまう。
      const install = build.steps.find(
        (step) => step.name === 'Install dependencies',
      );
      expect(install.env.QWEN_SKIP_PREPARE).toBe('1');
      const upload = build.steps.find(
        (step) => step.name === 'Upload build artifact',
      );
      expect(upload.uses).toMatch(/^actions\/upload-artifact@/);
      expect(upload.with.name).toBe('e2e-build');
      expect(upload.with['retention-days']).toBe(1);
    });

    it('gates the build like the legs, so a skipped build skips them', () => {
      // The three fork-gated legs carry the build's exact gate; the nightly
      // legs are narrower (schedule/dispatch only), which is a subset.
      // フォークのゲートを持つ 3 つの脚は、ビルドと全く同じゲートを持つ。夜間の脚はより狭い（schedule/dispatch のみ）ので、その部分集合になる。
      for (const job of [
        'e2e-test-linux',
        'e2e-test-macos',
        'e2e-interactive-opentui',
      ]) {
        expect(yml.jobs[job].if, job).toBe(build.if);
      }
      // The whole expression, not a substring: the workflow declares no
      // pull_request trigger, so the `event_name != 'pull_request' ||`
      // prefix is the only clause that is ever true. Dropping it would skip
      // the build — and every leg behind it — on every real event, green.
      //
      // 日本語
      // 部分文字列ではなく式全体を比較する: このワークフローは pull_request トリガーを宣言していないので、
      // `event_name != 'pull_request' ||` の接頭部分だけが常に真になる唯一の節である。これを落とすと、
      // 実際のすべてのイベントでビルド —— とその後ろの全脚 —— がスキップされ、しかも緑になる。
      expect(build.if).toBe(
        "${{ github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository }}",
      );
    });

    it('keeps the web-shell regression job building during its install', () => {
      // That job has no build step of its own: its tree comes solely from
      // the prepare script that the install runs, so it must not carry the skip
      // the artifact-fed legs carry.
      //
      // 日本語
      // そのジョブには自前のビルドステップが無い: そのツリーはインストールが実行する prepare スクリプトだけから作られるので、
      // アーティファクトを受け取る脚が持つスキップ指定を持ってはならない。
      const install = yml.jobs['web-shell-browser-regression'].steps.find(
        (step) => step.name === 'Install dependencies',
      );
      expect(install.env?.QWEN_SKIP_PREPARE).toBeUndefined();
    });

    it.each(legs)('%s unpacks the shared build instead of building', (job) => {
      const { needs, steps } = yml.jobs[job];
      expect(needs).toEqual(['build']);
      const names = steps.map((step) => step.name);
      expect(names).not.toContain('Build project');
      expect(names).not.toContain('Bundle CLI for E2E tests');
      const download = steps.find(
        (step) => step.name === 'Download build artifact',
      );
      expect(download.with.name).toBe('e2e-build');
      const unpack = steps.find(
        (step) => step.name === 'Unpack build artifact',
      );
      expect(unpack.run).toContain('.github/scripts/e2e-build-unpack.sh');
      // Unpack before anything runs the CLI, after node_modules exist.
      // CLI を実行するものより前、かつ node_modules ができた後に展開する。
      expect(names.indexOf('Install dependencies')).toBeLessThan(
        names.indexOf('Unpack build artifact'),
      );
      expect(names.indexOf('Unpack build artifact')).toBeLessThan(
        names.findIndex((name) => name.startsWith('Run ')),
      );
      const install = steps.find(
        (step) => step.name === 'Install dependencies',
      );
      expect(install.env.QWEN_SKIP_PREPARE).toBe('1');
    });

    it('keeps the docker sandbox image build on the leg', () => {
      // The image builds inside Docker from the checkout, so it is not part
      // of the archive; the leg still prepares it under the host locks.
      // イメージはチェックアウトから Docker 内でビルドされるのでアーカイブには含まれない。脚は引き続きホストのロックの下でそれを準備する。
      expect(e2eRunScript).toContain('npm run build:sandbox');
    });
  });

  // 【補足】依存関係インストール（pnpm install）を必ず上限付き再試行ループで包むことの検証。
  describe('install retry', () => {
    // Run 34700339334 died at the build job's bare `npm ci` before any test
    // ran — the same install reproduces clean at that commit, so the failure
    // was a transient the tree could not explain — and every leg behind
    // `needs: [build]` went down with it. repo-hygiene.yml and
    // qwen-autofix.yml already wrap their installs in this exact bounded
    // retry; a regression to a bare unretried install is silent until the next
    // transient reddens a main run, so pin the shape on every install step.
    //
    // 日本語
    // 実行 34700339334 は、テストが走る前にビルドジョブの素の `npm ci` で死んだ —— そのコミットで同じインストールを
    // 再現すると問題なく通ったので、ツリーでは説明できない一時的な失敗だった —— そして `needs: [build]` の後ろの全脚が道連れになった。
    // repo-hygiene.yml と qwen-autofix.yml はすでにインストールをこれと全く同じ上限付き再試行で包んでいる。
    // 再試行なしの素のインストールへの退行は、次の一時的失敗が main の実行を赤くするまで気付かれないので、
    // すべてのインストールステップでその形を固定する。
    const installSteps = Object.entries(yml.jobs).flatMap(([jobName, job]) =>
      (job.steps ?? [])
        .filter((step) => step.name === 'Install dependencies')
        .map((step) => [jobName, step]),
    );

    it('wraps every Install dependencies step in the bounded retry', () => {
      // Six jobs install: the build, the three artifact-fed legs, the
      // nightly legs, and the web-shell browser gate. A new job adding a
      // bare install must fail here, not in a main-branch run.
      //
      // 日本語
      // インストールを行うジョブは 6 つ: ビルド、アーティファクトを受け取る 3 つの脚、夜間の脚、そして web-shell のブラウザゲート。
      // 素のインストールを追加した新しいジョブは、main ブランチの実行ではなくここで失敗しなければならない。
      expect(installSteps.map(([jobName]) => jobName).sort()).toEqual([
        'build',
        'e2e-interactive-opentui',
        'e2e-test-linux',
        'e2e-test-macos',
        'isolated-nightly',
        'web-shell-browser-regression',
      ]);
      // Fragment pins, not a byte-exact body: a formatting-only rewrite or
      // a post-install line appended after `done` must stay green (the repo
      // pins this same recipe in qwen-autofix.yml by fragment), while
      // dropping the loop, the backoff, or the failure exit still reddens.
      //
      // 日本語
      // バイト単位で一致する本文ではなく断片で固定する: 書式だけの書き換えや、`done` の後に追加されたインストール後の行は
      // 緑のままでなければならない（リポジトリは qwen-autofix.yml でも同じレシピを断片で固定している）。一方で、
      // ループ・バックオフ・失敗時の exit のどれかを落とすと赤になる。
      for (const [jobName, step] of installSteps) {
        expect(step.run, jobName).toContain('for attempt in 1 2 3; do');
        expect(step.run, jobName).toContain(
          'if corepack pnpm install --frozen-lockfile --prefer-offline --reporter=append-only; then',
        );
        expect(step.run, jobName).toContain('exit 1');
        expect(step.run, jobName).toContain('sleep $((attempt * 15))');
        expect(step.run, jobName).toContain('break');
        expect(step.run, jobName).toContain(
          'if [[ "${attempt}" == "3" ]]; then',
        );
        expect(step.run, jobName).toContain(
          'if [[ "${attempt}" != "1" ]]; then',
        );
        // The ::warning:: keeps an absorbed install transient countable even
        // though the recovered job concludes green — the same rule the
        // upload-artifact retry's announce step follows. Deleting the echo
        // from any one copy must red this loop.
        //
        // 日本語
        // ::warning:: があるので、吸収された一時的なインストール失敗は、回復したジョブが緑で終わっても数えられる ——
        // upload-artifact の再試行の告知ステップと同じルール。どれか 1 つのコピーから echo を消すとこのループが赤になる。
        expect(step.run, jobName).toContain(
          'echo "::warning::corepack pnpm install',
        );
        // The defect under test is a bare `corepack pnpm install` line outside the loop.
        // テスト対象の不具合は、ループの外にある素の `corepack pnpm install` 行である。
        expect(step.run, jobName).not.toMatch(/^\s*corepack pnpm install/m);
      }
    });

    // Fail closed on the mention, not on a recognised spelling: the ways
    // shell can write one command cannot be enumerated against a regex. The
    // previous pair exempted a whole body for carrying any retry loop — a
    // trailing bare install rode the exemption — and saw only installs
    // opening their line, so `cd … && pnpm install` and `time pnpm install` were
    // invisible. The exemption is keyed on the line's shape, never the
    // step's name: a name key pardons the six pinned bodies wholesale, so a
    // bare install appended after `done` would ride the step's identity
    // with its body never read. Require every executable line mentioning
    // `pnpm install` to open with one of the two retry-loop lines pinned above,
    // so an unrecognised shape reddens the suite for a human to judge
    // instead of passing silently. Full-line `#` comments never execute, so
    // a body quoting the recipe in prose is excluded rather than flagged.
    //
    // 日本語
    // 認識できた綴りではなく「言及」があることで安全側に失敗させる: シェルで 1 つのコマンドを書く方法は正規表現で
    // 列挙しきれない。以前の正規表現の組は、何らかの再試行ループを含む本文全体を免除していたため、末尾の素のインストールが
    // その免除に便乗できた。また行頭で始まるインストールしか見ていなかったので、`cd … && pnpm install` や
    // `time pnpm install` は見えなかった。免除は行の形をキーにし、ステップ名は決してキーにしない: 名前をキーにすると、
    // 固定済みの 6 つの本文が丸ごと免除され、`done` の後に追加された素のインストールが、本文を一度も読まれないまま
    // ステップの名前に便乗してしまう。`pnpm install` に言及する実行可能な行はすべて、上で固定した 2 つの再試行ループの行の
    // どちらかで始まることを要求する。これにより、認識できない形は黙って通らず、スイートを赤にして人間の判断に回す。
    // 行全体が `#` コメントの行は実行されないので、レシピを文章として引用している本文はフラグを立てずに除外する。
    const retriedInstallLines = [
      'if corepack pnpm install --frozen-lockfile --prefer-offline --reporter=append-only; then',
      'echo "::warning::corepack pnpm install',
    ];
    const findUnretriedInstalls = (jobs) =>
      Object.entries(jobs).flatMap(([jobName, job]) =>
        (job.steps ?? [])
          .filter(
            (step) =>
              typeof step.run === 'string' &&
              step.run
                .split('\n')
                .filter((line) => !line.trimStart().startsWith('#'))
                .some(
                  (line) =>
                    line.includes('pnpm install') &&
                    !retriedInstallLines.some((ok) =>
                      line.trimStart().startsWith(ok),
                    ),
                ),
          )
          .map((step) => `${jobName}/${step.name ?? '(unnamed)'}`),
      );

    it('retries every pnpm install run body, whatever the step is named', () => {
      // The name-keyed collection above misses an install hiding under any
      // other step name — repo-hygiene.yml and qwen-autofix.yml call theirs
      // 'Install dependencies and build' — so scan the command itself.
      //
      // 日本語
      // 上の名前をキーにした収集は、他のステップ名の下に隠れたインストールを見逃す —— repo-hygiene.yml と
      // qwen-autofix.yml はそれを 'Install dependencies and build' と呼んでいる —— ので、コマンド自体を走査する。
      expect(findUnretriedInstalls(yml.jobs)).toEqual([]);
    });

    it('flags an unretried install however shell spells it', () => {
      // Each synthetic body slipped the old regex pair — the loop exempting
      // a trailing bare install was the filed escape; the rest never open
      // their install line. The real bodies ride along under their own keys
      // to pin that the allowlist recognises exactly the two retried lines,
      // and `build` is overridden by a copy carrying a bare install appended
      // after `done` — the shape a name-keyed exemption pardons unread. A
      // comment-only mention stays unflagged because it never executes.
      //
      // 日本語
      // それぞれの人工的な本文は、古い正規表現の組をすり抜けたものである —— 末尾の素のインストールを免除してしまうループが
      // 報告された抜け道で、残りはインストールの行頭がそもそもインストールで始まらない。実際の本文も自分のキーで
      // 一緒に検査し、許可リストがちょうど 2 つの再試行付きの行を認識することを固定する。また `build` は、
      // `done` の後に素のインストールを追加したコピーで上書きしている —— 名前をキーにした免除なら読まずに見逃す形である。
      // コメントだけの言及は実行されないので、フラグは立たないままである。
      const jobs = {
        ...Object.fromEntries(
          installSteps.map(([jobName, step]) => [jobName, { steps: [step] }]),
        ),
        build: {
          steps: [
            {
              name: 'Install dependencies',
              run: [
                'for attempt in 1 2 3; do',
                '  if corepack pnpm install --frozen-lockfile --prefer-offline --reporter=append-only; then',
                '    if [[ "${attempt}" != "1" ]]; then',
                '      echo "::warning::corepack pnpm install failed $((attempt - 1)) time(s)"',
                '    fi',
                '    break',
                '  fi',
                '  if [[ "${attempt}" == "3" ]]; then',
                '    exit 1',
                '  fi',
                '  sleep $((attempt * 15))',
                'done',
                'cd integration-tests && pnpm install',
              ].join('\n'),
            },
          ],
        },
        synthetic: {
          steps: [
            {
              name: 'Install dependencies and build',
              run: [
                'for attempt in 1 2 3; do',
                '  npx playwright install --with-deps chromium && break',
                'done',
                'corepack pnpm install --frozen-lockfile --prefer-offline --reporter=append-only',
              ].join('\n'),
            },
            {
              name: 'Install integration dependencies',
              run: 'cd integration-tests && pnpm install',
            },
            { name: 'Time the install', run: 'time pnpm install' },
            {
              name: 'Retry the install once',
              run: 'for attempt in 1; do pnpm install --prefer-offline; done',
            },
            {
              name: 'Mention the recipe',
              run: '# pnpm install is retried elsewhere\necho done',
            },
          ],
        },
      };
      expect(findUnretriedInstalls(jobs)).toEqual([
        'build/Install dependencies',
        'synthetic/Install dependencies and build',
        'synthetic/Install integration dependencies',
        'synthetic/Time the install',
        'synthetic/Retry the install once',
      ]);
    });
  });

  // 【補足】E2E の一時ファイルを /tmp ではなく /var/tmp 配下に作り、終了時に削除することを確認する。
  // 【推測】/tmp が tmpfs（メモリ上）で容量が小さいホストや、他ジョブとの共有による汚染を避けるため。
  it('routes Linux E2E scratch files away from /tmp', () => {
    expect(e2eRunScript).toContain('mktemp -d /var/tmp/qwen-ci-XXXXXX');
    expect(e2eRunScript).toContain('rm -rf "$QWEN_CI_TMPDIR"');
  });
});

// 【補足】npm 公開形式の成果物をインストールして受け入れテストを行う installed-npm ジョブの検証。
// PR では走らせず、夜間と手動実行だけで動くこと、再試行なし・未処理エラーを無視しないことを確認する。
describe('installed npm acceptance workflow', () => {
  const workflow = parse(
    readFileSync('.github/workflows/tui-parity.yml', 'utf8'),
  );
  const job = workflow.jobs['installed-npm'];
  it('runs installed acceptance nightly and manually, never for PR updates', () => {
    expect(Object.keys(workflow.on).sort()).toEqual([
      'pull_request',
      'schedule',
      'workflow_dispatch',
    ]);
    expect(workflow.on.schedule).toEqual([{ cron: '17 19 * * *' }]);
    expect(job.if).toBe(
      "${{ github.event_name == 'schedule' || github.event_name == 'workflow_dispatch' }}",
    );
    expect(job.needs).toBeUndefined();
    expect(workflow.jobs.changes.if).toBeUndefined();
  });
  it('keeps installed setup independent of the original source parity budget', () => {
    expect(workflow.jobs.parity['timeout-minutes']).toBe(60);
    expect(job['timeout-minutes']).toBe(60);
    expect(
      job.steps.some((step) => step.uses?.startsWith('oven-sh/setup-bun')),
    ).toBe(false);
  });
  it('runs the full installed file without retries or ignored unhandled errors', () => {
    const step = job.steps.find(
      (entry) => entry.name === 'Nine installed npm acceptance cases',
    );
    expect(step.run).toContain(
      '--config integration-tests/vitest.installed.config.ts',
    );
    expect(step.run).toContain('--retry=0');
    expect(step.run).toContain('--dangerouslyIgnoreUnhandledErrors=false');
    expect(step.run).not.toContain(' -t ');
  });
  it('always retains unique attempt evidence', () => {
    const upload = job.steps.find(
      (entry) => entry.name === 'Upload installed npm evidence',
    );
    expect(upload.if).toContain('always()');
    expect(upload.with.name).toContain('github.run_id');
    expect(upload.with.name).toContain('github.run_attempt');
    expect(upload.with['if-no-files-found']).toBe('error');
  });
});

// 【補足】installed-npm が作った正規（canonical）のアーティファクトを、複数の POSIX ホスト・Node/npm の組み合わせで
// インストールして検証する installed-distribution ジョブの構成を固定する。
describe('installed distribution matrix workflow', () => {
  const workflow = parse(
    readFileSync('.github/workflows/tui-parity.yml', 'utf8'),
  );
  const canonical = workflow.jobs['installed-npm'];
  const job = workflow.jobs['installed-distribution'];
  const names = job.steps.map((step) => step.name);
  const named = (name) => job.steps.find((step) => step.name === name);

  it('uploads one successful audited tarball and both canonical sidecars', () => {
    const upload = canonical.steps.find(
      (step) => step.name === 'Upload canonical installed npm artifact',
    );
    expect(upload.if).toBe('${{ success() }}');
    expect(canonical.outputs['canonical-artifact-id']).toBe(
      '${{ steps.canonical.outputs.artifact-id }}',
    );
    expect(upload.id).toBe('canonical');
    expect(upload.with.name).toBe(
      'installed-npm-canonical-${{ github.run_id }}-${{ github.run_attempt }}',
    );
    const root =
      '${{ runner.temp }}/qwen-installed-${{ github.run_id }}-${{ github.run_attempt }}';
    expect(upload.with.path.split('\n')).toEqual([
      `${root}/AUDITED-ARTIFACT.json`,
      `${root}/published-files.json`,
      `${root}/tarballs/*.tgz`,
    ]);
    expect(upload.with['if-no-files-found']).toBe('error');
    const canonicalNames = canonical.steps.map((step) => step.name);
    expect(canonicalNames.indexOf(upload.name)).toBeGreaterThan(
      canonicalNames.indexOf('Nine installed npm acceptance cases'),
    );
  });

  it('runs all four actual POSIX hosts after canonical acceptance succeeds', () => {
    expect(job.needs).toBe('installed-npm');
    expect(job.if).toBeUndefined();
    expect(job['runs-on']).toBe('${{ matrix.os }}');
    expect(job.strategy['fail-fast']).toBe(false);
    expect(job.strategy.matrix.include).toEqual([
      {
        os: 'ubuntu-24.04',
        target: 'linux-x64',
        platform: 'linux',
        arch: 'x64',
      },
      {
        os: 'ubuntu-24.04-arm',
        target: 'linux-arm64',
        platform: 'linux',
        arch: 'arm64',
      },
      {
        os: 'macos-15',
        target: 'darwin-arm64',
        platform: 'darwin',
        arch: 'arm64',
      },
      {
        os: 'macos-15-intel',
        target: 'darwin-x64',
        platform: 'darwin',
        arch: 'x64',
      },
    ]);
    const host = named('Assert actual distribution host');
    expect(host.env).toEqual({
      EXPECTED_PLATFORM: '${{ matrix.platform }}',
      EXPECTED_ARCH: '${{ matrix.arch }}',
    });
    expect(host.run).toContain(
      'assert.equal(process.platform,process.env.EXPECTED_PLATFORM)',
    );
    expect(host.run).toContain(
      'assert.equal(process.arch,process.env.EXPECTED_ARCH)',
    );
    expect(host.run).toContain('getconf GNU_LIBC_VERSION');
    expect(job['timeout-minutes']).toBe(120);
  });

  it('captures real pinned Node/npm pairs before returning to the Node24 controller', () => {
    const setups = job.steps.filter((step) =>
      step.uses?.startsWith('actions/setup-node@'),
    );
    expect(setups.map((step) => step.with['node-version'])).toEqual([
      '22.23.2',
      '26.4.0',
      '24.19.0',
    ]);
    for (const version of ['22', '26']) {
      const capture = named(`Capture actual Node${version} npm toolchain`);
      expect(capture.run).toContain(
        `QWEN_DISTRIBUTION_NODE${version}=$(command -v node)`,
      );
      expect(capture.run).toContain(
        `QWEN_DISTRIBUTION_NPM${version}=$(node -p`,
      );
      expect(capture.run).toContain('realpathSync(process.argv[1])');
    }
    expect(
      job.steps.some((step) => step.uses?.startsWith('oven-sh/setup-bun')),
    ).toBe(false);
    expect(named('Install dependencies').env.QWEN_SKIP_PREPARE).toBe('1');
    expect(named('Build and bundle checkout').run).toBe(
      'npm run build && npm run bundle',
    );
  });

  it('binds the same downloaded canonical artifact once before either product leg', () => {
    const download = named('Download canonical installed npm artifact');
    expect(download.uses).toMatch(/^actions\/download-artifact@/);
    expect(download.with['artifact-ids']).toBe(
      '${{ needs.installed-npm.outputs.canonical-artifact-id }}',
    );
    expect(download.with.name).toBeUndefined();
    expect(download.with.path).toBe(
      '${{ env.QWEN_DISTRIBUTION_ARTIFACT_DIR }}',
    );
    expect(named('Bind canonical artifact to this checkout').run).toBe(
      'node --import tsx integration-tests/installed/bind-distribution-artifact.ts "$QWEN_DISTRIBUTION_ARTIFACT_DIR" "$QWEN_DISTRIBUTION_ARTIFACT"',
    );
    expect(
      names.indexOf('Download canonical installed npm artifact'),
    ).toBeLessThan(names.indexOf('Bind canonical artifact to this checkout'));
    expect(
      names.indexOf('Bind canonical artifact to this checkout'),
    ).toBeLessThan(
      names.indexOf('Twelve Node22 global and npx acceptance cases'),
    );
    const paths = named('Prepare distribution attempt paths');
    expect(paths.env.DISTRIBUTION_TARGET).toBe('${{ matrix.target }}');
    expect(paths.run).toContain(
      'QWEN_DISTRIBUTION_ARTIFACT=${RUNNER_TEMP}/qwen-distribution-bound.json',
    );
    expect(paths.run).toContain('>> "$GITHUB_ENV"');
    expect(names.indexOf(paths.name)).toBeLessThan(
      names.indexOf('Capture actual Node22 npm toolchain'),
    );
    expect(
      job.steps.some((step) => /npm pack|prepare:package/.test(step.run ?? '')),
    ).toBe(false);
  });

  it('runs two serial whole-file legs without masking failure or retrying assertions', () => {
    const node22 = named('Twelve Node22 global and npx acceptance cases');
    const node26 = named('Twelve Node26 global and npx acceptance cases');
    for (const [major, patch, step] of [
      ['22', '22.23.2', node22],
      ['26', '26.4.0', node26],
    ]) {
      expect(step.env).toEqual({
        QWEN_DISTRIBUTION_NODE:
          '${{ env.QWEN_DISTRIBUTION_NODE' + major + ' }}',
        QWEN_DISTRIBUTION_NPM: '${{ env.QWEN_DISTRIBUTION_NPM' + major + ' }}',
        QWEN_DISTRIBUTION_NODE_VERSION: patch,
        QWEN_DISTRIBUTION_OUT:
          '${{ env.QWEN_DISTRIBUTION_ROOT_OUT }}/node' + major,
      });
      expect(step.run).toBe(
        'npx vitest run --config integration-tests/vitest.distribution.config.ts --retry=0 --bail=1 --maxWorkers=1 --minWorkers=1 --dangerouslyIgnoreUnhandledErrors=false',
      );
      expect(step.if).toBeUndefined();
      expect(step['continue-on-error']).toBeUndefined();
    }
    expect(job['continue-on-error']).toBeUndefined();
    expect(names.indexOf(node22.name)).toBeLessThan(names.indexOf(node26.name));
  });

  it('always uploads uniquely named host/run/attempt evidence', () => {
    const upload = named('Upload distribution attempt evidence');
    expect(upload.if).toBe('${{ always() }}');
    expect(upload.with.name).toBe(
      'installed-distribution-${{ matrix.target }}-${{ github.run_id }}-${{ github.run_attempt }}',
    );
    expect(upload.with.path.split('\n')).toEqual([
      '${{ env.QWEN_DISTRIBUTION_ROOT_OUT }}',
      '${{ env.QWEN_DISTRIBUTION_ARTIFACT }}',
      '!${{ env.QWEN_DISTRIBUTION_ROOT_OUT }}/**/home/.npm/**',
      '!${{ env.QWEN_DISTRIBUTION_ROOT_OUT }}/**/verified-tar/**',
      '!${{ env.QWEN_DISTRIBUTION_ROOT_OUT }}/**/global-ignore-scripts/prefix/**',
    ]);
    expect(upload.with['if-no-files-found']).toBe('error');
  });
});
