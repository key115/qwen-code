/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { globSync } from 'glob';
import { describe, expect, it } from 'vitest';

import integrationConfig from '../../integration-tests/vitest.config.js';
import { getWorkflowJob, getWorkflowStep } from './workflow-helpers.js';

// 【補足】このファイルの役割: CI 定義（主に .github/workflows/ci.yml）の「配線」を固定する
// メタテスト。ワークフロー YAML を文字列として読み、getWorkflowJob / getWorkflowStep
// （scripts/tests/workflow-helpers.js。ジョブ・ステップ単位の YAML 断片を切り出す補助関数）で
// 該当部分を取り出して、コマンドや if 条件・順序が意図どおりかを検査する。一部はスクリプトを実際に実行する。
// 主な検証対象:
//   - no-AK（API キー不要＝実モデルを使わない、偽プロバイダーで動く）結合テストの専用ゲート。
//     package.json の test:integration:no-ak:sandbox:none の対象ファイル一覧と、除外理由付きの一覧。
//   - テスト失敗の終了コードが握りつぶされないこと、秘密情報（API キー）がゲートに渡らないこと。
//   - PR のチェックアウトを正しいコミットに固定する仕組み、Windows/自前ランナー（self-hosted）向け設定。
//   - Windows の 8.3 短縮名（RUNNER~1）が TEMP に混入していないかを調べるガードスクリプト。
// コメントが非常に詳しいのは、過去の事故（数字付きの issue 番号や日付）の経緯を残すため。
// CI を変更したら、この種のテストも合わせて更新する必要がある（AGENTS.md の規約）。

// 【補足】定数: NO_AK_SCRIPT / INTEGRATION_TYPECHECK_SCRIPT は package.json のスクリプト名、
// *_ACTION_PATH は自作の composite action（複数ステップを 1 つにまとめた再利用部品）の定義ファイル、
// GUARD_STEP は「チェックアウトが期待したコミットを含むか」確認するステップ名。
const ROOT = path.resolve(import.meta.dirname, '../..');
const NO_AK_SCRIPT = 'test:integration:no-ak:sandbox:none';
const INTEGRATION_TYPECHECK_SCRIPT = 'typecheck:integration';
const GUARD_ACTION_PATH = '.github/actions/verify-checkout-head/action.yml';
const CONFIGURE_ACTION_PATH =
  '.github/actions/configure-windows-runner/action.yml';
const NODE_ACTION_PATH = '.github/actions/self-hosted-node/action.yml';
const GUARD_STEP = 'Verify checkout includes expected head commit';

describe('no-AK integration CI wiring', () => {
  // 【補足】Unix ドメインソケットのパスは OS 制限で約 108 バイト未満でなければならない。
  // ランナーの RUNNER_TEMP は長くなり得るので、CI は TMPDIR を /var/tmp/qwen-ci-XXXXXX という短い
  // パスに付け替えている。手順:
  //   1. 3 つのテストジョブ（Linux/macOS/Windows）から TMPDIR 付け替え部分を切り出し、全く同じであることを確認。
  //   2. その断片を、180 文字の長い RUNNER_TEMP を与えて bash で実際に実行する。
  //   3. 付け替え後のパスが短く、シンボリックリンクを含まず（pwd -P と一致＝identity-stable）、
  //      ソケットを作ってもパス長制限内に収まることを確認する。
  it.runIf(process.platform === 'linux')(
    'keeps Linux Unix socket paths short and identity-stable',
    () => {
      const workflow = readFileSync(
        path.join(ROOT, '.github/workflows/ci.yml'),
        'utf8',
      );
      const routingBlocks = ['test', 'test_macos_shards', 'test_windows'].map(
        (jobName) => {
          const testStep = getWorkflowStep(
            getWorkflowJob(workflow, jobName),
            'Run tests and generate reports',
          );
          const start = testStep.indexOf('export TMPDIR=');
          expect(
            start,
            `${jobName}: TMPDIR routing block`,
          ).toBeGreaterThanOrEqual(0);
          const end = testStep.indexOf('\n          ( while true', start);
          expect(end, `${jobName}: sampler sentinel`).toBeGreaterThan(start);
          return testStep.slice(start, end);
        },
      );
      expect(new Set(routingBlocks)).toHaveLength(1);
      const [routeTemp] = routingBlocks;
      const root = mkdtempSync(path.join(tmpdir(), 'ci-temp-routing-'));
      const longRunnerTemp = path.join(root, 'x'.repeat(180));

      try {
        mkdirSync(longRunnerTemp);
        const [routedTemp, resolvedTemp] = execFileSync(
          'bash',
          [
            '-c',
            `${routeTemp}\nprintf '%s\\n%s\\n' "$TMPDIR" "$(cd "$TMPDIR" && pwd -P)"`,
          ],
          {
            encoding: 'utf8',
            env: {
              ...process.env,
              RUNNER_OS: 'Linux',
              RUNNER_TEMP: longRunnerTemp,
            },
          },
        )
          .trim()
          .split('\n');

        expect(resolvedTemp).toBe(routedTemp);
        expect(routedTemp).toMatch(/^\/var\/tmp\/qwen-ci-/);
        expect(existsSync(routedTemp)).toBe(false);
        expect(
          Buffer.byteLength(
            path.join(routedTemp, 'qwen-agent-view-XXXXXX', 'supervisor.sock'),
          ),
        ).toBeLessThan(108);
        expect(
          workflow.match(/mktemp -d \/var\/tmp\/qwen-ci-XXXXXX/g),
        ).toHaveLength(3);
        expect(workflow).toContain('QWEN_CI_TMPDIR="$(mktemp -d');
        expect(workflow).toContain('if [ -n "$QWEN_CI_TMPDIR" ]; then');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  // 【補足】テスト実行は「set +e でテストを実行 → 終了コードを RC に保存 → set -e → 負荷サンプラーを
  // 停止 → exit "$RC"」の順で包まれている。この順序が崩れると、テストが失敗してもジョブが成功扱い
  // になったり、後片付けが走らなかったりする。各コマンドの出現位置が単調増加することで順序を確認する。
  // Windows ジョブは既知の失敗があるワークスペース/スクリプト全体は警告扱いにし、インストーラーの
  // テストだけの終了コードで成否を決める構成になっている。
  it('preserves test failures in every wrapped OS job', () => {
    const workflow = readFileSync(
      path.join(ROOT, '.github/workflows/ci.yml'),
      'utf8',
    );

    for (const jobName of ['test', 'test_macos_shards']) {
      const testStep = getWorkflowStep(
        getWorkflowJob(workflow, jobName),
        'Run tests and generate reports',
      );
      expect(testStep).toContain(
        'trap \'rm -rf "$TMPDIR" 2>/dev/null || true\' EXIT',
      );
      let previous = -1;
      for (const command of [
        'set +e',
        // The Linux job runs the suites through the lane script.
        // Linux ジョブはレーン用スクリプト経由でテスト群を実行する。
        jobName === 'test'
          ? '.github/scripts/ci/run-unit-test-lanes.sh'
          : 'node scripts/run-macos-ci-group.js',
        'RC=$?',
        'set -e',
        'pkill -TERM -P "$SAMPLER_PID" 2>/dev/null || true',
        'kill "$SAMPLER_PID" 2>/dev/null || true',
        'exit "$RC"',
      ]) {
        const index = testStep.indexOf(command);
        expect(index, `${jobName}: ${command}`).toBeGreaterThan(previous);
        previous = index;
      }
    }

    const windowsStep = getWorkflowStep(
      getWorkflowJob(workflow, 'test_windows'),
      'Run tests and generate reports',
    );
    let previous = -1;
    for (const command of [
      'set +e',
      'npm run test:ci:workspaces',
      'WORKSPACE_RC=$?',
      'if [ "$WORKSPACE_RC" -ne 0 ]; then',
      '::warning::The Windows workspace suite has known baseline failures',
      'npm run test:scripts',
      'SCRIPTS_RC=$?',
      'if [ "$SCRIPTS_RC" -ne 0 ]; then',
      '::warning::The complete Windows script suite has known baseline failures',
      'npx vitest run scripts/tests/install-script.test.js scripts/tests/opentui-preview-install.test.js --config scripts/tests/vitest.config.ts --retry=0 --bail=1 --maxWorkers=1 --minWorkers=1 --dangerouslyIgnoreUnhandledErrors=false',
      'INSTALLER_RC=$?',
      'set -e',
      'pkill -TERM -P "$SAMPLER_PID" 2>/dev/null || true',
      'kill "$SAMPLER_PID" 2>/dev/null || true',
      'exit "$INSTALLER_RC"',
    ]) {
      const index = windowsStep.indexOf(command);
      expect(index, `test_windows: ${command}`).toBeGreaterThan(previous);
      previous = index;
    }
  });

  // 【補足】自前の ECS ランナー（名前が ecs-qwen- で始まる）でだけ、Vitest のワーカー数上限を
  // リポジトリ変数 QWEN_CI_VITEST_MAX_WORKERS（既定 4）で調整できること。GitHub ホストのランナーでは
  // 空文字（＝Vitest の既定値）になる。
  it('uses a tunable max for every Vitest pool on ECS', () => {
    const workflow = readFileSync(
      path.join(ROOT, '.github/workflows/ci.yml'),
      'utf8',
    );
    const testStep = getWorkflowStep(
      getWorkflowJob(workflow, 'test'),
      'Run tests and generate reports',
    );

    for (const name of ['VITEST_MAX_THREADS', 'VITEST_MAX_FORKS']) {
      expect(testStep).toContain(
        `${name}: "\${{ startsWith(runner.name, 'ecs-qwen-') && (vars.QWEN_CI_VITEST_MAX_WORKERS || '4') || '' }}"`,
      );
    }
    for (const name of ['VITEST_MIN_THREADS', 'VITEST_MIN_FORKS']) {
      expect(testStep).toContain(
        `${name}: "\${{ startsWith(runner.name, 'ecs-qwen-') && '1' || '' }}"`,
      );
    }
    // The latency-budget skip shares this fleet predicate; if the line is
    // dropped, renamed, or its expression altered, every millisecond budget
    // silently dies on every lane while the helper tests stay green.
    // レイテンシ予算（処理時間の上限チェック）のスキップも同じランナー判定式を共有する。この行が消える、
    // 名前が変わる、式が変わると、補助関数のテストは緑のまま、すべてのレーンでミリ秒単位の予算チェックが
    // 気付かれずに無効化（または誤適用）されてしまう。
    expect(testStep).toContain(
      `QWEN_SKIP_LATENCY_BUDGETS: "\${{ startsWith(runner.name, 'ecs-qwen-') && '1' || '' }}"`,
    );
  });

  // 【補足】no-AK ゲートのスクリプト定義が、型チェック（typecheck:integration）を含み、
  // 期待した対象ファイル一覧と完全一致し、一覧の各ファイルが実在することを確認する。
  it('defines a focused no-AK integration script', () => {
    const packageJson = JSON.parse(
      readFileSync(path.join(ROOT, 'package.json'), 'utf8'),
    );

    expect(packageJson.scripts[INTEGRATION_TYPECHECK_SCRIPT]).toBe(
      'tsc -p integration-tests/tsconfig.json --pretty false',
    );
    expect(packageJson.scripts.typecheck).toContain(
      `npm run ${INTEGRATION_TYPECHECK_SCRIPT}`,
    );
    const expectedFiles = [
      './fake-openai-server.test.ts',
      './generated-ui-acceptance/fixtures.test.ts',
      './generated-ui-acceptance/harness.test.ts',
      './generated-ui-acceptance/live-case.test.ts',
      './generated-ui-acceptance/live-config.test.ts',
      './test-helper.test.ts',
      './chat-transcript-contract.test.ts',
      './skill-hooks-invocation-parity.test.ts',
      './skill-hooks-resume.test.ts',
      './qwen-live-m4-acp-call.test.ts',
      './qwen-live-m4-acp-permission.test.ts',
      './qwen-live-m4-acp-steering.test.ts',
      './qwen-live-m4-acp-multibackend.test.ts',
      './qwen-live-m1-call.test.ts',
      './qwen-live-m2-inject.test.ts',
      './qwen-live-m2-permission.test.ts',
      './qwen-live-m2-steering.test.ts',
      './cli/_prompt-latency-policy.test.ts',
      './cli/agent-loop-parity.test.ts',
      './cli/agent-loop-visibility.test.ts',
      './cli/acp-agent-loop-parity.test.ts',
      './cli/hosted-harness-process.test.ts',
      './cli/daemon-invocation-context.test.ts',
      './cli/headless-workflow-skill.test.ts',
      './cli/workflow-ancestor-discovery.test.ts',
      './cli/daemon-workflow-ancestor-trust.test.ts',
      './cli/workflow-intent.test.ts',
      './cli/workflow-mode.test.ts',
      './cli/acp-workflow-mode.test.ts',
      './cli/daemon-workflow-intent.test.ts',
      './cli/daemon-workflow-mode.test.ts',
      './cli/daemon-workflow-background.test.ts',
      './cli/list_directory.test.ts',
      './cli/tool-hook-context.test.ts',
      './cli/tool-hook-updated-input.test.ts',
      './cli/mods-prompt-submit.test.ts',
      './cli/mods-claude-332.test.ts',
      './cli/mods-env-settings-telemetry.test.ts',
      './cli/mods-acp.test.ts',
      './cli/qwen-serve-conversations-root.test.ts',
      './cli/qwen-serve-routes.test.ts',
      './cli/qwen-serve-restart-recovery.test.ts',
      './cli/qwen-serve-liveness-grace.test.ts',
      './cli/qwen-serve-scheduled-task-delete.test.ts',
      './cli/qwen-serve-session-cd.test.ts',
      './cli/qwen-serve-session-scheduled-tasks.test.ts',
      './cli/qwen-serve-workspace-input-history.test.ts',
      './cli/qwen-serve-generated-ui-state.test.ts',
      './cli/qwen-serve-mod-rows.test.ts',
      './cli/qwen-serve-streaming.test.ts',
      './cli/qwen-serve-feedback.test.ts',
      './cli/qwen-serve-standalone-concurrency.test.ts',
      './cli/qwen-serve-turn-resources.test.ts',
      './helpers/hosted-sse-observer.test.ts',
      './interactive/workflow-completion.test.ts',
      './interactive/workflow-intent.test.ts',
      './interactive/workflow-mode.test.ts',
      './interactive/mods-tool-middleware.test.ts',
      './interactive/mods-prompt-submit.test.ts',
      './interactive/mods-assistant-message.test.ts',
      './interactive/mods-band-claude-332.test.ts',
      './interactive/statusline-parity.test.ts',
      './interactive/tui-editor-parity.test.ts',
      './interactive/tui-input-ownership.test.ts',
      './interactive/tui-agent-loop-parity.test.ts',
      './sdk-typescript/abort-and-lifecycle.test.ts',
      './sdk-typescript/permission-control.test.ts',
      './sdk-typescript/sdk-mcp-server.test.ts',
      './sdk-typescript/subagents.test.ts',
      './sdk-typescript/system-control.test.ts',
      './sdk-typescript/tool-control.test.ts',
      './sdk-typescript/workflow-intent.test.ts',
      './sdk-typescript/workflow-mode.test.ts',
    ];
    expect(packageJson.scripts[NO_AK_SCRIPT]).toBe(
      [
        'cross-env QWEN_SANDBOX=false vitest run --root ./integration-tests --poolOptions.forks.maxForks 2',
        ...expectedFiles,
      ].join(' '),
    );
    // Vitest positional args are filename filters, not paths: a renamed entry
    // matches nothing while the other filters keep vitest exiting 0, so the
    // gate would report pass with that file's coverage silently gone.
    // Vitest の位置引数はパスではなくファイル名のフィルター（部分一致）: 名前が変わったエントリは
    // 何にもマッチしないが、他のフィルターがあるので vitest は終了コード 0 のまま。そのためゲートは
    // 成功を報告し、そのファイルの検証だけが黙って消えてしまう。
    for (const entry of expectedFiles) {
      expect(
        existsSync(path.join(ROOT, 'integration-tests', entry)),
        entry,
      ).toBe(true);
    }
  });

  // 【補足】結合テストの「全件棚卸し」。手順:
  //   1. integration-tests/vitest.config.js の include/exclude で実際に収集されるファイルを求める。
  //   2. git 管理下の *.test.ts のうち、収集対象のものを候補とする。
  //   3. no-AK スクリプトの各フィルターが候補のちょうど 1 件に一致することを確認（多重一致の検出）。
  //   4. 選ばれなかった候補が、理由付きの除外リスト（exemptions）と完全一致することを確認。
  // 新しい結合テストを追加したら、no-AK ゲートに入れるか、理由を書いて除外するかの判断を強制する仕組み。
  it('accounts for every runnable integration test and every no-AK filter', () => {
    const integrationRoot = path.join(ROOT, 'integration-tests');
    const collectedFiles = new Set(
      globSync(integrationConfig.test.include, {
        cwd: integrationRoot,
        ignore: integrationConfig.test.exclude,
        dot: true,
        nodir: true,
        posix: true,
      }),
    );
    const candidates = execFileSync(
      'git',
      ['ls-files', '-z', '--', 'integration-tests'],
      { cwd: ROOT, encoding: 'utf8' },
    )
      .split('\0')
      .map((file) => file.slice('integration-tests/'.length))
      .filter((file) => file.endsWith('.test.ts') && collectedFiles.has(file));
    const packageJson = JSON.parse(
      readFileSync(path.join(ROOT, 'package.json'), 'utf8'),
    );
    const entries = packageJson.scripts[NO_AK_SCRIPT].split(/\s+/).filter(
      (arg, index, args) =>
        arg.startsWith('./') && args[index - 1] !== '--root',
    );
    const selected = new Set();
    for (const entry of entries) {
      const filter = entry.slice(2).toLocaleLowerCase();
      const matches = candidates
        .filter((file) => file.toLocaleLowerCase().includes(filter))
        .sort();
      if (entry === './test-helper.test.ts') {
        // Existing substring collision; pin both files without expanding CI.
        // 既存の部分文字列の衝突（2 ファイルに一致してしまう）。CI を広げずに両方を固定しておく。
        expect(matches, entry).toEqual([
          'sdk-typescript/test-helper.test.ts',
          'test-helper.test.ts',
        ]);
      } else {
        expect(matches, `${entry}: ${matches.join(', ')}`).toHaveLength(1);
      }
      for (const file of matches) selected.add(file);
    }

    // The no-AK job has a 20-minute budget. Keep existing omissions explicit;
    // credential-free suites need a runtime-budget decision before enrollment.
    // no-AK ジョブの実行時間予算は 20 分。既存の除外は明示的に残す。認証情報不要のテストでも、
    // 登録する前に実行時間予算の観点で判断が必要。
    // 【補足】理由の値: 'Real model required'=本物の LLM が必要、'Runtime budget'=時間がかかりすぎる、
    // 'Dedicated TUI parity gate'=TUI 専用の別ゲートで実行、など。
    const exemptions = {
      'channel-plugin.test.ts': 'Real model required',
      'chat-transcript-document.test.ts': 'Browser gate; runtime budget',
      'cli/_first-output-benchmark.test.ts': 'Runtime budget',
      'cli/acp-cron.test.ts': 'Runtime budget',
      'cli/acp-integration.test.ts': 'Runtime budget',
      'cli/advisor-tool.test.ts': 'Runtime budget',
      'cli/cron-tools.test.ts': 'Real model required',
      'cli/edit.test.ts': 'Real model required',
      'cli/extensions-install.test.ts': 'Runtime budget',
      'cli/external-context-mem0-daemon-delete.test.ts': 'Runtime budget',
      'cli/external-context-mem0-daemon-write.test.ts': 'Runtime budget',
      'cli/file-system.test.ts': 'Real model required',
      'cli/gen-ai-telemetry.test.ts': 'Runtime budget',
      'cli/hosted-latency-baseline.test.ts': 'Runtime budget',
      'cli/json-output.test.ts': 'Runtime budget',
      'cli/json-schema.test.ts': 'Real model required',
      'cli/mcp_server_cyclic_schema.test.ts': 'Real model required',
      'cli/mock-acp-typecheck.test.ts': 'Runtime budget',
      'cli/monitor.test.ts': 'Real model required',
      'cli/notebook-edit.test.ts': 'Real model required',
      'cli/qwen-config-dir.test.ts': 'Real model required',
      'cli/qwen-daemon-startup-benchmark.test.ts': 'Benchmark runtime budget',
      'cli/qwen-daemon-vs-cli-benchmark.test.ts': 'Benchmark runtime budget',
      'cli/qwen-serve-baseline.test.ts': 'Benchmark runtime budget',
      'cli/qwen-serve-channel-workers.test.ts': 'Runtime budget',
      'cli/qwen-serve-client-mcp.test.ts': 'Runtime budget',
      'cli/qwen-serve-live-journal-recovery.test.ts': 'Runtime budget',
      'cli/qwen-serve-web-shell-live-journal-recovery.test.ts':
        'Runtime budget',
      'cli/read_many_files.test.ts': 'Real model required',
      'cli/run_shell_command.test.ts': 'Real model required',
      'cli/save_memory.test.ts': 'Real model required',
      'cli/settings-migration.test.ts': 'Runtime budget',
      'cli/simple-mcp-server.test.ts': 'Real model required',
      'cli/sleep-interception.test.ts': 'Real model required',
      'cli/stdin-context.test.ts': 'Real model required',
      'cli/subagent-hook-owner.test.ts': 'Runtime budget',
      'cli/telemetry.test.ts': 'Real model required',
      'cli/todo_write.test.ts': 'Real model required',
      'cli/tool-search.test.ts': 'Real model required',
      'cli/update-target-version.test.ts': 'Runtime budget',
      'cli/utf-bom-encoding.test.ts': 'Runtime budget',
      'cli/write_file.test.ts': 'Real model required',
      'export-artifact-contract.test.ts': 'Runtime budget',
      'generated-ui-acceptance/cases.test.ts':
        'Opt-in Chromium evaluator tests',
      'generated-ui-acceptance/live.test.ts':
        'Real model and Chromium required',
      'generated-ui-acceptance/replay.test.ts':
        'Opt-in Chromium replay; runtime budget',
      'globalSetup.test.ts': 'Runtime budget',
      'helpers/hosted-relay-headers.test.ts': 'Runtime budget',
      'helpers/wire-rows.test.ts': 'Runtime budget',
      'interactive/command-output-visibility.test.ts': 'Runtime budget',
      'interactive/context-compress-interactive.test.ts': 'Runtime budget',
      'interactive/cron-interactive.test.ts': 'Real model required',
      'interactive/ctrl-c-exit.test.ts': 'Runtime budget',
      'interactive/external-context-auto-recall.test.ts': 'Runtime budget',
      'interactive/external-context-mem0-write.test.ts': 'Runtime budget',
      'interactive/file-system-interactive.test.ts': 'Runtime budget',
      'interactive/hooks-command.test.ts': 'Runtime budget',
      'interactive/interactive-session-viewport.test.ts': 'Runtime budget',
      'interactive/interactive-session.test.ts': 'Runtime budget',
      'interactive/mid-turn-submit-interactive.test.ts': 'Runtime budget',
      'interactive/mixed-input-crash.test.ts': 'Runtime budget',
      'interactive/protocol-tags-interactive.test.ts': 'Runtime budget',
      'interactive/submitted-prompt-provenance.test.ts': 'Runtime budget',
      'interactive/tui-checkpoint-restore.test.ts': 'Dedicated TUI parity gate',
      'interactive/tui-clipboard-source.test.ts': 'Dedicated TUI parity gate',
      'interactive/tui-extension-acquisition.test.ts':
        'Dedicated TUI parity gate',
      'interactive/tui-foreground-shell.test.ts': 'Dedicated TUI parity gate',
      'interactive/tui-dual-output.test.ts': 'Dedicated TUI parity gate',
      'interactive/tui-memory-manager.test.ts': 'Dedicated TUI parity gate',
      'interactive/tui-migration.test.ts': 'Runtime budget',
      'interactive/tui-session-recovery.test.ts': 'Dedicated TUI parity gate',
      'renderer-matrix.test.ts': 'Runtime budget',
      'scratch-dir.test.ts': 'Runtime budget',
      'sdk-typescript/configuration-options.test.ts': 'Real model required',
      'sdk-typescript/mcp-server.test.ts': 'Real model required',
      'sdk-typescript/message-event-pairing.test.ts': 'Real model required',
      'sdk-typescript/multi-turn.test.ts': 'Real model required',
      'sdk-typescript/session-id.test.ts': 'Real model required',
      'sdk-typescript/single-turn.test.ts': 'Real model required',
    };
    for (const [file, reason] of Object.entries(exemptions)) {
      expect(reason, `${file}: exemption reason`).toMatch(/\S/);
    }
    expect(
      candidates.filter((file) => !selected.has(file)).sort(),
      'Every runnable test must be selected or explicitly exempted with a reason',
    ).toEqual(Object.keys(exemptions).sort());
  });

  it('runs the no-AK integration script as its own check on PRs and the merge queue', () => {
    // The gate ran as a step inside the Ubuntu `test` job from #8313 until
    // it moved out: a step is invisible to anything that reads check names,
    // and the PR review bot ruled from the (merge_group-only, hence skipped
    // on every PR) `Integration Tests (CLI, No Sandbox)` check that a changed
    // integration test "never ran" while this gate had executed it and
    // passed inside `test` (#9895 round 15). A check of its own carries the
    // fact in its name. The env isolation and the two-event condition are
    // the gate's contract and must survive the move unchanged.
    // このゲートは #8313 から、Ubuntu の `test` ジョブ内の 1 ステップとして実行されていたが、後に独立した。
    // ステップはチェック名を読むものからは見えない。実際、PR レビューボットは（merge_group 専用なので
    // すべての PR でスキップされる）`Integration Tests (CLI, No Sandbox)` チェックを見て、変更された
    // 結合テストが「一度も実行されていない」と判定した。実際にはこのゲートが `test` 内で実行し成功していた
    // のに、である（#9895 第 15 ラウンド）。独立したチェックなら、その事実がチェック名に表れる。
    // 環境変数の隔離と、2 つのイベント（pull_request と merge_group）で動く条件はゲートの契約であり、
    // 移動後も変えてはならない。
    const workflow = readFileSync(
      path.join(ROOT, '.github/workflows/ci.yml'),
      'utf8',
    );
    const ubuntuJob = getWorkflowJob(workflow, 'test');
    const macosJob = getWorkflowJob(workflow, 'test_macos_shards');
    const windowsJob = getWorkflowJob(workflow, 'test_windows');
    const gateJob = getWorkflowJob(workflow, 'integration_no_ak');
    const classifyJob = getWorkflowJob(workflow, 'classify_pr');
    const permissionsIndex = workflow.indexOf('\npermissions:');
    expect(permissionsIndex).toBeGreaterThan(0);
    const workflowTriggers = workflow.slice(0, permissionsIndex);
    expect(workflowTriggers).toContain('\n  pull_request:\n');
    expect(workflowTriggers).toContain('\n  merge_group:\n');

    expect(workflow.split(`npm run ${NO_AK_SCRIPT}`).length - 1).toBe(1);
    for (const [name, job] of Object.entries({
      test: ubuntuJob,
      test_macos_shards: macosJob,
      test_windows: windowsJob,
    })) {
      expect(job, `${name} must not run the no-AK script`).not.toContain(
        NO_AK_SCRIPT,
      );
    }

    // The gate runs as two shards over test_build's tree; the aggregate
    // job carries the required check name and fails when the build or any
    // shard fails.
    // ゲートは test_build ジョブが作ったツリーを使い、2 つのシャード（分割実行）で動く。集約ジョブが
    // 必須チェックの名前を持ち、ビルドかいずれかのシャードが失敗したら失敗する。
    expect(gateJob).toContain(
      "    name: 'Integration Tests (no-AK, shard ${{ matrix.shard }}/2)'",
    );
    expect(gateJob).toContain(
      "    needs:\n      - 'classify_pr'\n      - 'test_build'\n",
    );
    expect(gateJob).toContain('        shard: [1, 2]');
    expect(gateJob).toContain(
      `npm run ${NO_AK_SCRIPT} -- --shard=\${{ matrix.shard }}/2`,
    );
    const resultJob = getWorkflowJob(workflow, 'integration_no_ak_result');
    expect(resultJob).toContain(
      "    name: 'Integration Tests (no-AK, No Sandbox)'",
    );
    expect(resultJob).toContain(
      "      - 'test_build'\n      - 'integration_no_ak'\n",
    );
    expect(resultJob).toContain(
      'test "$BUILD_RESULT" = success && test "$SHARDS_RESULT" = success',
    );
    expect(
      resultJob.split('\n').find((line) => line.startsWith('    if:')),
    ).toBe(gateJob.split('\n').find((line) => line.startsWith('    if:')));
    // Same trust class as lint (PR code on the pool, zero secrets by
    // construction — 2026-11-02 extension of the 2026-10-31 decision),
    // never a hard-coded pool. Pin the runs-on line itself: the timeout line
    // also mentions lint_runner, so a bare substring stays green under a
    // runs-on-only revert.
    // lint と同じ信頼区分（PR のコードをランナープールで実行するが、構造上秘密情報はゼロ ——
    // 2026-10-31 の決定を 2026-11-02 に拡張）であり、決してプールを直書きしない。runs-on 行そのものを
    // 固定する: timeout の行も lint_runner に言及しているので、単なる部分文字列の確認だと、runs-on だけを
    // 元に戻す変更でも緑のままになってしまう。
    expect(gateJob).toContain(
      "runs-on: '${{ fromJSON(needs.classify_pr.outputs.lint_runner",
    );
    const jobIf = gateJob
      .split('\n')
      .find((line) => line.startsWith('    if:'));
    expect(jobIf).toContain("needs.classify_pr.outputs.skip_ci != 'true'");
    expect(jobIf).toContain(
      "(github.event_name == 'pull_request' || github.event_name == 'merge_group')",
    );
    // Event PR head SHA on pull_request, queue head on merge_group — the same
    // shape the Ubuntu gate uses, so this check tests the pushed tree, not
    // the lagging merge ref.
    // pull_request ではイベントの PR head SHA を、merge_group ではキューの head をチェックアウトする ——
    // Ubuntu のゲートと同じ形。これによりこのチェックは、遅れて更新されるマージ ref ではなく、
    // プッシュされたツリーそのものをテストする。
    expect(getWorkflowStep(gateJob, 'Checkout')).toContain(
      "github.event_name == 'pull_request' && github.event.pull_request.head.sha",
    );
    const trustedClassifierCheckout = getWorkflowStep(
      classifyJob,
      'Checkout trusted CI classifier',
    );
    expect(classifyJob).toContain(
      "ci_profile: '${{ steps.ci_profile.outputs.ci_profile }}'",
    );
    // The classifier wrapper calls `repos/{}/pulls/{}/files` and
    // `repos/{}/pulls/{}`, so the job token needs `pull-requests` scope:
    // the workflow-level grant lists none, and without a job-level block a
    // same-repo PR's file listing 403s and classification falls back to
    // `full` — a regression against the base lane that classified under
    // `pull-requests: 'write'` (#10548 verify F1).
    // 分類器のラッパーは `repos/{}/pulls/{}/files` と `repos/{}/pulls/{}` を呼ぶので、ジョブのトークンには
    // `pull-requests` スコープが必要。ワークフロー全体の権限付与にはそれが無く、ジョブ単位の
    // permissions ブロックが無いと同一リポジトリ PR のファイル一覧取得が 403 になり、分類が `full` に
    // フォールバックする —— `pull-requests: 'write'` で分類していた基準レーンに対する退行になる
    // （#10548 検証 F1）。
    // 【補足】分類器（classifier）は PR の変更ファイルから CI プロファイル（docs_only / github_ci_only /
    // java_only / full）を決め、不要な重いジョブを省く。PR 側のコードを実行させないよう、ベースブランチ
    // （信頼できる側）のスクリプトを別パスに疎チェックアウトして使う点も下で確認している。
    expect(classifyJob).toContain(
      "    permissions:\n      contents: 'read'\n      pull-requests: 'read'",
    );
    expect(trustedClassifierCheckout).toContain(
      'if: "${{ github.event_name == \'pull_request\' }}"',
    );
    expect(trustedClassifierCheckout).toContain(
      "repository: '${{ github.repository }}'",
    );
    expect(trustedClassifierCheckout).toContain(
      "ref: '${{ github.event.pull_request.base.sha }}'",
    );
    expect(trustedClassifierCheckout).toContain(
      "path: 'trusted-ci-classifier'",
    );
    expect(trustedClassifierCheckout).toContain(
      "sparse-checkout: '.github/scripts/ci'",
    );
    expect(trustedClassifierCheckout).toContain('persist-credentials: false');
    expect(trustedClassifierCheckout).not.toContain('head.sha');

    const trustedClassifier = getWorkflowStep(
      classifyJob,
      'Classify CI profile from trusted base',
    );
    expect(trustedClassifier).toContain(
      'trusted-ci-classifier/.github/scripts/ci/classify-pr-profile.sh "${GITHUB_REPOSITORY}" "${PR_NUMBER}"',
    );
    expect(trustedClassifier).toContain(
      'docs_only|github_ci_only|java_only|full) ;;',
    );
    expect(trustedClassifier).toContain('profile=full');
    // The classify_pr job output resolves against the step ID: renaming it
    // empties the output and every consumer silently falls back to `full` —
    // fail-safe direction, but a silent perf regression nothing would notice.
    // classify_pr ジョブの出力はステップ ID を参照して解決される: ID を変えると出力が空になり、利用側は
    // すべて黙って `full` にフォールバックする —— 安全側ではあるが、誰も気付かない性能退行になる。
    expect(trustedClassifier).toContain("id: 'ci_profile'");
    expect(trustedClassifier).toContain(
      'echo "ci_profile=${profile}" >> "${GITHUB_OUTPUT}"',
    );
    expect(classifyJob).not.toContain('collaborators/${PR_AUTHOR}/permission');
    expect(classifyJob).not.toContain('CI_BOT_PAT');
    expect(workflow).toContain(
      '.github/scripts/update-ecs-runner-qwen-workflow.test.mjs',
    );

    // Every consumer uses the profile that was already computed from the
    // base checkout. None may execute a classifier from the PR checkout —
    // and none may repoint the env binding to a literal: `profile=
    // "\${TRUSTED_CI_PROFILE:-full}"` falls back silently, so a dropped
    // binding turns every docs_only/github_ci_only PR into a full 34-step
    // pool run with no degraded-path warning.
    // 利用側はすべて、ベースのチェックアウトから計算済みのプロファイルを使う。PR のチェックアウトから
    // 分類器を実行するものがあってはならない —— また、環境変数の結び付けをリテラルに差し替えても
    // いけない: `profile="\${TRUSTED_CI_PROFILE:-full}"` は黙ってフォールバックするので、結び付けが
    // 消えると docs_only / github_ci_only の PR がすべて、劣化経路の警告もなく 34 ステップのフル実行になる。
    for (const profileStep of [
      getWorkflowStep(ubuntuJob, 'Use trusted CI profile'),
      getWorkflowStep(
        getWorkflowJob(workflow, 'lint_and_static'),
        'Use trusted CI profile',
      ),
      getWorkflowStep(gateJob, 'Use trusted CI profile'),
    ]) {
      expect(profileStep).toContain("id: 'ci_profile'");
      expect(profileStep).toContain(
        "TRUSTED_CI_PROFILE: '${{ needs.classify_pr.outputs.ci_profile }}'",
      );
      expect(profileStep).toContain('profile="${TRUSTED_CI_PROFILE:-full}"');
      // The allowlist case line and the output write are load-bearing in
      // the consumers too: dropping the echo empties
      // steps.ci_profile.outputs.ci_profile, so every downstream profile
      // gate mis-compares; dropping the case line lets an unexpected
      // profile value pass through unnormalized.
      // java_only either passes through (the gate and test skip their
      // steps on it) or, in lint_and_static, maps to its full payload.
      // 許可リストの case 行と出力の書き込みは利用側でも重要な役割を担う: echo を消すと
      // steps.ci_profile.outputs.ci_profile が空になり、後続のプロファイル判定がすべて誤る。case 行を
      // 消すと想定外のプロファイル値が正規化されずに通ってしまう。
      // java_only はそのまま通る（ゲートと test はその値でステップを飛ばす）か、lint_and_static では
      // full の処理内容に対応付けられる。
      expect(profileStep).toMatch(
        /docs_only\|github_ci_only\|(?:java_only\|)?full\) ;;/,
      );
      expect(profileStep).toContain('java_only');
      expect(profileStep).toContain(
        'echo "ci_profile=${profile}" >> "${GITHUB_OUTPUT}"',
      );
      // Degraded path (classify_pr failed or was skipped, so the output is
      // empty) must not log a byte-identical line to a legitimate `full`
      // classification: the breadcrumb is the only signal that distinguishes a
      // producer failure from a PR that really is full-profile.
      // 劣化経路（classify_pr が失敗またはスキップされ、出力が空）では、正当な `full` 分類と
      // バイト単位で同じログを出してはならない: この痕跡（警告）だけが、出力側の失敗と、本当に
      // full プロファイルの PR とを区別できる唯一の手がかりだから。
      expect(profileStep).toContain('if [ -z "${TRUSTED_CI_PROFILE}" ]; then');
      expect(profileStep).toContain(
        'echo "::warning::classify_pr produced no ci_profile output (classifier job failed or was skipped); running full CI."',
      );
      expect(profileStep).not.toContain('classify-pr-profile.sh');
      expect(profileStep).not.toContain('GH_TOKEN');
    }
    for (const stepName of [
      'Setup Node.js (hosted)',
      'Use pre-installed Node.js (self-hosted)',
      'Disk floor gate (self-hosted)',
      'Install Dependencies',
      'Run required no-AK integration gate',
    ]) {
      expect(
        getWorkflowStep(gateJob, stepName),
        `${stepName} must honour the CI profile`,
      ).toContain("steps.ci_profile.outputs.ci_profile == 'full'");
    }

    // 【補足】自前ランナーでは依存インストール前にディスク残量の下限を確認する。失敗を無視する
    // 書き方（continue-on-error や || true）が無いこと、プロファイル決定後・インストール前に
    // あることを確認する。
    const diskFloorGate = getWorkflowStep(
      gateJob,
      'Disk floor gate (self-hosted)',
    );
    expect(diskFloorGate).toContain(
      "if: \"${{ steps.ci_profile.outputs.ci_profile == 'full' && runner.environment == 'self-hosted' }}\"",
    );
    expect(diskFloorGate).toContain(
      'run: \'bash .github/scripts/check-disk-floor.sh "${GITHUB_WORKSPACE}" "${RUNNER_TEMP:-/tmp}"\'',
    );
    expect(diskFloorGate).not.toContain('continue-on-error');
    expect(diskFloorGate).not.toContain('|| true');
    expect(diskFloorGate).not.toContain('env:');
    expect(gateJob.indexOf("id: 'ci_profile'")).toBeLessThan(
      gateJob.indexOf("name: 'Disk floor gate (self-hosted)'"),
    );
    expect(
      gateJob.indexOf("name: 'Disk floor gate (self-hosted)'"),
    ).toBeLessThan(gateJob.indexOf("name: 'Install Dependencies'"));

    const gateStep = getWorkflowStep(
      gateJob,
      'Run required no-AK integration gate',
    );
    const integrationTypecheckCommand = `npm run ${INTEGRATION_TYPECHECK_SCRIPT}`;
    expect(gateStep).toContain(integrationTypecheckCommand);
    expect(gateStep).toContain(`npm run ${NO_AK_SCRIPT}`);
    expect(gateStep.indexOf(integrationTypecheckCommand)).toBeLessThan(
      gateStep.indexOf(`npm run ${NO_AK_SCRIPT}`),
    );
    // The job's first step publishes the run-unique HOME via GITHUB_ENV
    // (2026-11-02 round-2: fork code starts at checkout/install, not at the
    // gate — HOME/USERPROFILE are job-wide, not gate-scoped); the gate keeps
    // QWEN_HOME + the key scrub.
    // ジョブ最初のステップが、実行ごとに一意な HOME を GITHUB_ENV 経由で公開する（2026-11-02 第 2 ラウンド:
    // フォーク由来のコードが動き始めるのはゲートではなく checkout/install の時点なので、HOME/USERPROFILE は
    // ゲート単位ではなくジョブ全体で設定する）。ゲート側には QWEN_HOME と API キーの空化が残る。
    expect(gateStep).toContain(
      "QWEN_HOME: '${{ runner.temp }}/qwen-no-ak-home-${{ github.run_id }}-${{ github.run_attempt }}/.qwen'",
    );
    expect(gateStep).toContain('timeout-minutes: 20');
    // The typecheck carries no heap cap of its own, unlike the workspace test
    // scripts, so it inherits Node's default old-space. Node 22 sizes that from
    // the CONTAINER's cgroup limit, not from the memory it can see: inside these
    // containers os.totalmem() reports the whole host (245 GB) and is irrelevant
    // to the heap ceiling. Measured on 2026-11-12 in throwaway containers from
    // the pool's own runner image (Node v22.23.4, the incident's version), no
    // NODE_OPTIONS set — `--memory` -> default heap_size_limit:
    //   2g -> 1048 MB   3g -> 1584 MB   4g -> 2096 MB   6g -> 2096 MB
    //   8g -> 2096 MB  12g -> 2096 MB  15g -> 4144 MB  16g -> 4144 MB
    // A tiered table, not an exact halving, hence the measurements over a
    // formula. On 2026-11-11 the typecheck died at ~2040 MB (job 130506292678)
    // on a container whose limit was 8 GiB — recovered from the hosts'
    // timestamped config backups, both snapshots bracketing the incident reading
    // 8g — which is exactly the 2096 MB row above. So Node's own default was the
    // cap and no host pressure was involved, but NOT because the container had
    // 4 GiB: it had 8, and 8 GiB defaults to ~2 GiB. The job log carries no heap
    // flag and no NODE_OPTIONS.
    //
    // 日本語
    // 型チェックには、ワークスペースのテストスクリプトと違って独自のヒープ上限が無いので、Node の既定の
    // old-space（V8 の長寿命オブジェクト用ヒープ）上限を引き継ぐ。Node 22 はこの上限を、見えている
    // メモリ量ではなくコンテナの cgroup 制限から決める: これらのコンテナ内では os.totalmem() はホスト全体
    // （245 GB）を返すので、ヒープ上限とは無関係。2026-11-12 にプール自身のランナーイメージ（事故時と同じ
    // Node v22.23.4）から作った使い捨てコンテナで、NODE_OPTIONS なしで測定した
    // `--memory` → 既定の heap_size_limit は上の表のとおり。
    // ちょうど半分ではなく段階的な表なので、計算式ではなく実測値を載せている。2026-11-11 に型チェックは
    // 約 2040 MB で落ちた（job 130506292678）。そのコンテナの制限は 8 GiB —— ホストのタイムスタンプ付き
    // 設定バックアップから復元した、事故を挟む両方のスナップショットが 8g —— で、まさに上の 2096 MB の行に
    // 当たる。つまり上限は Node 自身の既定値でありホスト側の圧迫は無関係だったが、それはコンテナが 4 GiB
    // だったからでは「ない」: 8 GiB あり、8 GiB の既定が約 2 GiB なのだ。ジョブログにはヒープ指定も
    // NODE_OPTIONS も無かった。
    //
    // With the flag, at --memory=8g the limit measures 4144 MB against that
    // 2096 MB default, leaving ~4 GiB of the container for the rest of tsc's RSS
    // (8 GiB − 4144 MiB ≈ 3.95 GiB, with no separate reserve claimed for the
    // resident set) — a real 2x raise, not a cap that lets old-space reach the
    // container ceiling and trade a diagnosable V8 abort for a kernel OOM kill.
    // That arithmetic is also the flag's floor: it is only safe from 8 GiB up.
    // At 4g the container's own default is 2096 MB, so a 4096 MB cap would take
    // the whole container and leave nothing for the rest of the process; below
    // 8 GiB the cap has to follow the container size instead. Do not lower it to
    // 3072 on the theory that it endangers an 8 GiB container; at or above
    // 8 GiB the evidence does not support that hazard.
    //
    // 日本語
    // フラグ（--max-old-space-size=4096）を付けると、--memory=8g で上限は既定の 2096 MB に対し 4144 MB
    // と測定され、コンテナの残り約 4 GiB が tsc のヒープ以外の常駐メモリ（RSS）に使える
    // （8 GiB − 4144 MiB ≈ 3.95 GiB。常駐分のために別枠を確保しているわけではない）—— 実質 2 倍への
    // 引き上げであり、old-space がコンテナ上限まで届いて、原因が分かる V8 の異常終了を、カーネルの
    // OOM kill（原因が分かりにくい強制終了）に置き換えてしまうような上限ではない。
    // この計算はフラグの下限条件でもある: 8 GiB 以上でのみ安全。4g ではコンテナ自身の既定が 2096 MB なので、
    // 4096 MB の上限はコンテナ全体を占め、プロセスの残りに何も残らない。8 GiB 未満では上限をコンテナサイズに
    // 合わせる必要がある。「8 GiB のコンテナを危険にする」という理屈で 3072 に下げてはならない。8 GiB 以上では
    // その危険を裏付ける証拠は無い。
    //
    // Both hosts moved to 16 GiB on 2026-11-12, where the default is already
    // 4144 MB and this cap is a no-op. It is kept because every config snapshot
    // since the 2026-11-08 scale-up used 8g — both snapshots bracketing the
    // incident read 8g, and the earlier 4g row predates that scale-up — so the
    // flag is what stops a future downscale from silently restoring the default
    // that failed. config.example.json is a template, not the live budget — that
    // lives in each host's /etc/qwen-ephemeral-runner/config.json. The hosted
    // lane keeps the default it has always passed with, under the same fleet
    // predicate as the worker caps.
    //
    // 日本語
    // 両ホストは 2026-11-12 に 16 GiB へ移行し、そこでは既定がすでに 4144 MB なのでこの上限は何もしない。
    // それでも残すのは、2026-11-08 の増強以降の設定スナップショットがすべて 8g だった（事故を挟む両方が 8g で、
    // それより前の 4g の行は増強前）ため、将来の縮小で失敗した既定値が黙って戻るのを防ぐのがこのフラグだから。
    // config.example.json はテンプレートであって実際の予算ではない —— 実際の値は各ホストの
    // /etc/qwen-ephemeral-runner/config.json にある。GitHub ホストのレーンは、ワーカー数上限と同じ
    // ランナー判定式のもとで、これまで通ってきた既定値のままにする。
    //
    // Through `env` on that one command, NOT the step's env block: the
    // zero-secrets contract above requires every value there but QWEN_HOME to
    // be the empty string, and is enforced by value on purpose so a credential
    // under an unanticipated name cannot ship green. A heap flag has no
    // business joining that exemption list.
    //
    // 日本語
    // 指定はそのコマンド 1 つに対する `env` で行い、ステップの env ブロックには「書かない」: 前述の
    // 秘密情報ゼロの契約では、そこにある値は QWEN_HOME 以外すべて空文字でなければならず、それを意図的に
    // 値で検査している。想定外の名前の認証情報が紛れ込んでも緑で通らないようにするためだ。ヒープ指定を
    // その例外リストに加える理由は無い。
    expect(gateStep).toContain(
      "ecs-qwen-*) typecheck_heap=('NODE_OPTIONS=--max-old-space-size=4096') ;;",
    );
    expect(gateStep).toContain(
      'env "${typecheck_heap[@]}" npm run typecheck:integration',
    );
    expect(gateStep).not.toContain('\n          NODE_OPTIONS: ');
    // HOME/USERPROFILE are job-wide now (first-step GITHUB_ENV), so the
    // gate must not re-pin them step-locally.
    // HOME/USERPROFILE は今はジョブ全体（最初のステップの GITHUB_ENV）で設定されるので、
    // ゲートのステップで再設定してはならない。
    expect(gateStep).not.toContain('\n          HOME: ');
    expect(gateStep).not.toContain('\n          USERPROFILE: ');
    // 【補足】既知の LLM 関連の環境変数すべてを、ゲートのステップで明示的に空文字に上書きすること。
    // ランナーに何か設定されていても、no-AK テストが本物の API を叩いたり鍵を漏らしたりしないようにする。
    // さらに Ubuntu の test ジョブとゲートが OpenAI 系の secrets を参照していないことも確認する。
    for (const key of [
      'API_KEY',
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_AUTH_TOKEN',
      'ANTHROPIC_BASE_URL',
      'ANTHROPIC_MODEL',
      'BAILIAN_CODING_PLAN_API_KEY',
      'BAILIAN_TOKEN_PLAN_API_KEY',
      'DASHSCOPE_API_KEY',
      'DEEPSEEK_API_KEY',
      'GEMINI_API_KEY',
      'GEMINI_MODEL',
      'GOOGLE_API_KEY',
      'GOOGLE_MODEL',
      'IDEALAB_API_KEY',
      'MINIMAX_API_KEY',
      'MODELSCOPE_API_KEY',
      'MOONSHOT_API_KEY',
      'OPENAI_API_KEY',
      'OPENAI_BASE_URL',
      'OPENAI_MODEL',
      'OPENROUTER_API_KEY',
      'QWEN_API_KEY',
      'QWENCLOUD_API_KEY',
      'QWENCLOUD_TOKEN_PLAN_API_KEY',
      'QWEN_DEFAULT_AUTH_TYPE',
      'QWEN_MODEL',
      'REQUESTY_API_KEY',
      'XAI_API_KEY',
      'ZAI_API_KEY',
    ]) {
      expect(gateStep).toContain(`\n          ${key}: ''`);
    }
    for (const job of [ubuntuJob, gateJob]) {
      expect(job).not.toContain('secrets.OPENAI_API_KEY');
      expect(job).not.toContain('secrets.OPENAI_BASE_URL');
      expect(job).not.toContain('secrets.OPENAI_MODEL');
    }
  });

  // 【補足】PR のチェックアウトを「イベント発生時の head SHA」に固定し、古いチェックアウトを
  // 検出するガード（共通の composite action）が全ジョブで正しく使われていることを確認する。
  it('pins PR checkouts to the event head even after the PR ref advances', () => {
    const workflow = readFileSync(
      path.join(ROOT, '.github/workflows/ci.yml'),
      'utf8',
    );
    const ubuntuJob = getWorkflowJob(workflow, 'test');
    const webShellJob = getWorkflowJob(workflow, 'web_shell_e2e_smoke');
    const lintJob = getWorkflowJob(workflow, 'lint_and_static');
    const windowsJob = getWorkflowJob(workflow, 'test_windows');
    const integrationJob = getWorkflowJob(workflow, 'integration_cli');
    const noAkJob = getWorkflowJob(workflow, 'integration_no_ak');

    // A retry retains the event head SHA while refs/pull/N/head may advance.
    // Only these four lanes currently run on pull_request.
    // 再実行（retry）してもイベントの head SHA は変わらないが、refs/pull/N/head は先に進み得る。
    // 現在 pull_request で動くのはこの 4 レーンだけ。
    for (const job of [ubuntuJob, lintJob, webShellJob, noAkJob]) {
      const checkout = getWorkflowStep(job, 'Checkout');
      expect(checkout).toContain(
        "github.event_name == 'pull_request' && github.event.pull_request.head.sha",
      );
      expect(checkout).not.toContain('refs/pull/');
      expect(checkout).toContain('fetch-depth: 1');
    }

    // The brittle merge-ref retry/refresh machinery is gone: in particular the
    // direct GitHub fetch (the self-hosted proxy times it out) and the forced
    // merge-ref checkout no longer exist.
    // 壊れやすかったマージ ref の再試行・更新の仕組みは撤去済み: 特に、GitHub からの直接 fetch
    // （自前ランナーのプロキシがタイムアウトさせていた）と、マージ ref の強制チェックアウトはもう無い。
    expect(ubuntuJob).not.toContain(
      "name: 'Fetch current PR merge ref from GitHub'",
    );
    expect(ubuntuJob).not.toContain('https://x-access-token:${GITHUB_TOKEN}');
    expect(ubuntuJob).not.toContain('git checkout --force "${merge_ref}"');
    expect(ubuntuJob).not.toContain(
      "name: 'Back off for stale merge ref to refresh'",
    );

    // The cheap sanity guard stays: fail loud if HEAD lacks the expected head
    // (PR head, or the merge-queue head once a job also runs on merge_group).
    // Its body lives in one composite action so the four gates cannot drift;
    // each caller keeps its own run condition and expected-SHA expression.
    // 安価な健全性ガードは残す: HEAD が期待した head（PR の head、または merge_group でも動くジョブなら
    // マージキューの head）を含まなければ、大きな音を立てて失敗する。本体は 1 つの composite action に
    // まとめ、4 つのゲートで食い違わないようにしている。各呼び出し側は自分の実行条件と期待 SHA の式を持つ。
    const guardAction = readFileSync(
      path.join(ROOT, GUARD_ACTION_PATH),
      'utf8',
    );
    // Pin the reject path as one contiguous block so ordering is part of the
    // contract: relocating `exit 1` into a never-taken branch would turn the
    // guard into a pass-through for the stale checkouts it must reject while
    // every substring pin stayed green.
    // 拒否経路は連続した 1 ブロックとして固定し、順序も契約の一部にする: `exit 1` を決して通らない
    // 分岐へ移すと、ガードは拒否すべき古いチェックアウトを素通りさせるのに、部分文字列ごとの確認は
    // すべて緑のままになってしまう。
    expect(guardAction).toContain(
      [
        'if ! git merge-base --is-ancestor "${EXPECTED_SHA}" HEAD; then',
        '          echo "::error::Checked out ref does not contain expected head ${EXPECTED_SHA}."',
        '          git log --oneline --decorate -5',
        '          exit 1',
        '        fi',
      ].join('\n'),
    );
    // Pin the input-to-env wiring too: re-binding EXPECTED_SHA to a context
    // value (e.g. github.sha) would pass for every checkout, including the
    // stale ones this guard must reject, while the pin above stays green.
    // 入力から環境変数への結び付けも固定する: EXPECTED_SHA をコンテキストの値（例: github.sha）に
    // 付け替えると、拒否すべき古いものも含めすべてのチェックアウトで通ってしまうのに、上の固定は緑のまま。
    expect(guardAction).toContain("EXPECTED_SHA: '${{ inputs.expected_sha }}'");

    const guardCalls = {
      test: getWorkflowStep(ubuntuJob, GUARD_STEP),
      lint_and_static: getWorkflowStep(lintJob, GUARD_STEP),
      web_shell_e2e_smoke: getWorkflowStep(webShellJob, GUARD_STEP),
      test_windows: getWorkflowStep(windowsJob, GUARD_STEP),
      integration_cli: getWorkflowStep(integrationJob, GUARD_STEP),
      integration_no_ak: getWorkflowStep(noAkJob, GUARD_STEP),
    };
    for (const [jobName, call] of Object.entries(guardCalls)) {
      expect(call, `${jobName} guard must use the shared action`).toContain(
        "uses: './.github/actions/verify-checkout-head'",
      );
    }
    expect(guardCalls.test).toContain(
      'expected_sha: "${{ github.event_name == \'merge_group\' && github.event.merge_group.head_sha || github.event.pull_request.head.sha }}"',
    );
    // Byte-identical to test's event-aware shape: the lint lane replicates
    // the same checkout contract on the same event surface.
    // test のイベント対応の形とバイト単位で同一: lint レーンは同じイベントに対して同じチェックアウト契約を再現する。
    expect(guardCalls.lint_and_static).toContain(
      'expected_sha: "${{ github.event_name == \'merge_group\' && github.event.merge_group.head_sha || github.event.pull_request.head.sha }}"',
    );
    expect(guardCalls.web_shell_e2e_smoke).toContain(
      "expected_sha: '${{ github.event.pull_request.head.sha }}'",
    );
    expect(guardCalls.test_windows).toContain(
      'expected_sha: "${{ github.event_name == \'merge_group\' && github.event.merge_group.head_sha || github.event.pull_request.head.sha }}"',
    );
    expect(guardCalls.integration_cli).toContain(
      "expected_sha: '${{ github.event.merge_group.head_sha }}'",
    );
    expect(guardCalls.integration_no_ak).toContain(
      'expected_sha: "${{ github.event_name == \'merge_group\' && github.event.merge_group.head_sha || github.event.pull_request.head.sha }}"',
    );

    // The run conditions are part of the guard's contract: scoping a guard to
    // the wrong runner class or dropping an event would silently disable it.
    // integration_cli has no step-level if; its job-level merge_group gate
    // already covers it.
    // 実行条件もガードの契約の一部: 誤ったランナー種別に限定したり、イベントを落としたりすると、
    // ガードが黙って無効化される。integration_cli にはステップ単位の if が無く、ジョブ単位の
    // merge_group 条件がそれを担っている。
    expect(guardCalls.test).toContain(
      "if: \"${{ needs.classify_pr.outputs.skip_ci != 'true' && (github.event_name == 'pull_request' || github.event_name == 'merge_group') }}\"",
    );
    expect(guardCalls.web_shell_e2e_smoke).toContain(
      'if: "${{ github.event_name == \'pull_request\' }}"',
    );
    expect(guardCalls.test_windows).toContain(
      "if: \"${{ needs.classify_pr.outputs.skip_ci != 'true' && (github.event_name == 'pull_request' || github.event_name == 'merge_group') }}\"",
    );
    expect(guardCalls.integration_cli).not.toContain('if:');
    // integration_no_ak likewise gates skip_ci and both events at job level.
    // integration_no_ak も同様に、skip_ci と両イベントの条件をジョブ単位で持つ。
    expect(guardCalls.integration_no_ak).not.toContain('if:');
  });

  // 【補足】Windows ゲートの設定一式: 自前プールを止めるスイッチ（kill-switch）と実行先の振り分け、
  // 自前ランナー向けの調整、TEMP の短縮名対策、Node.js の入手経路（ホスト型はダウンロード、自前は既存を使用）、
  // ステップの順序、そして同じ設定を検証するスモークワークフロー（windows-runner-smoke.yml）との一致。
  it('pins the Windows gate kill-switch routing, tuning, and Node split', () => {
    const workflow = readFileSync(
      path.join(ROOT, '.github/workflows/ci.yml'),
      'utf8',
    );
    const windowsJob = getWorkflowJob(workflow, 'test_windows');

    // The runs-on expression is the Windows gate's escape hatch and its fork
    // trust policy: pull requests never reach the pool, because a
    // pull_request run executes the PR's own YAML and could rewrite runs-on
    // itself. Pin the whole line so a variable typo, a quoting regression in
    // the nested ''true'' escapes, or an && / || regrouping fails here
    // instead of surfacing only when the switch is flipped — or when a fork
    // PR finds the persistent pool.
    // runs-on の式は、Windows ゲートの非常口であり、フォークに対する信頼ポリシーでもある: pull request は
    // 決してプールに届かない。pull_request の実行は PR 自身の YAML を使うので、runs-on 自体を書き換えられて
    // しまうからだ。行全体を固定するので、変数名の誤字、入れ子の ''true'' エスケープのクォート退行、
    // && / || のくくり方の変化は、スイッチを切り替えた時やフォーク PR が常駐プールに届いた時ではなく、ここで失敗する。
    const windowsRunsOn = windowsJob
      .split('\n')
      .find((line) => line.startsWith('    runs-on:'));
    expect(windowsRunsOn).toBe(
      `    runs-on: '\${{ vars.MAINTAINER_ECS_RUNNER_DISABLED != ''true'' && github.event_name != ''pull_request'' && fromJSON(''["self-hosted", "Windows", "X64", "ecs-win"]'') || fromJSON(''["windows-2022"]'') }}'`,
    );
    expect(windowsJob.split('\n')).toContain('    timeout-minutes: 60');

    // The guard must stay wired to the expected head for this job: the
    // event-aware shape, since the revived triggers have no merge-queue head.
    // このジョブでもガードは期待した head に結び付いていなければならない: 復活させたトリガーには
    // マージキューの head が無いので、イベント対応の形にする。
    const guard = getWorkflowStep(windowsJob, GUARD_STEP);
    expect(guard).toContain("uses: './.github/actions/verify-checkout-head'");
    expect(guard).toContain(
      'expected_sha: "${{ github.event_name == \'merge_group\' && github.event.merge_group.head_sha || github.event.pull_request.head.sha }}"',
    );

    // The self-hosted-only tuning comes from the composite action shared with
    // windows-runner-smoke.yml, and only runs on self-hosted machines.
    // 自前ランナー専用の調整は windows-runner-smoke.yml と共有の composite action から来ており、
    // 自前マシンでのみ実行される。
    const configure = getWorkflowStep(
      windowsJob,
      'Configure self-hosted Windows test environment',
    );
    expect(configure).toContain(
      "if: \"${{ needs.classify_pr.outputs.skip_ci != 'true' && runner.environment == 'self-hosted' }}\"",
    );
    expect(configure).toContain(
      "uses: './.github/actions/configure-windows-runner'",
    );
    const redirectTemp = getWorkflowStep(
      windowsJob,
      'Point temp at a short-alias-free directory',
    );
    expect(redirectTemp).toContain(
      "if: \"${{ needs.classify_pr.outputs.skip_ci != 'true' && runner.environment != 'self-hosted' }}\"",
    );
    // Pin the run block as one contiguous chunk so ordering is part of the
    // contract: under PowerShell 5.1 an undefined $temp expands to empty, so
    // if the assignment moves below the Out-File lines the step still writes
    // TEMP=/TMP= to GITHUB_ENV and exits green. The shell pin matters for the
    // same reason: Out-File's default is UTF-16LE on PowerShell 5.1, so the
    // -Encoding utf8 spelling only carries its meaning there.
    // run ブロックは連続した 1 チャンクとして固定し、順序も契約に含める: PowerShell 5.1 では未定義の $temp は
    // 空文字に展開されるので、代入が Out-File 行より下に移っても、ステップは TEMP=/TMP= を GITHUB_ENV に
    // 書いて成功してしまう。shell の固定も同じ理由: PowerShell 5.1 の Out-File の既定は UTF-16LE なので、
    // -Encoding utf8 という指定はそこで初めて意味を持つ。
    // 【補足】8.3 短縮名（RUNNER~1 のような旧 DOS 形式の名前）が TEMP に入ると、同じディレクトリが
    // 2 通りのパスで表され、パス比較を行うテストが誤動作する。そのため短縮名を含まない場所に付け替える。
    expect(redirectTemp).toContain(
      [
        "$temp = Join-Path $env:RUNNER_WORKSPACE 'qwen-code-temp'",
        'New-Item -ItemType Directory -Force -Path $temp | Out-Null',
        '"TEMP=$temp" | Out-File -FilePath $env:GITHUB_ENV -Encoding utf8 -Append',
        '"TMP=$temp" | Out-File -FilePath $env:GITHUB_ENV -Encoding utf8 -Append',
      ]
        .map((line) => `          ${line}`)
        .join('\n'),
    );
    expect(redirectTemp).toContain("shell: 'powershell'");
    const verifyTemp = getWorkflowStep(
      windowsJob,
      'Verify temp paths carry no short alias',
    );
    expect(verifyTemp).toContain(
      'if: "${{ needs.classify_pr.outputs.skip_ci != \'true\' }}"',
    );
    expect(verifyTemp).toContain('fs.realpathSync(value)');
    // The guard's decisions are asserted by executing it, below; pinning the
    // JS text here only fixes its spelling in place.
    // ガードの判定内容は下の describe で実際に実行して検証する。ここで JS の文字列を固定するのは、
    // 書き方をその場で固定するだけ。
    const configureAction = readFileSync(
      path.join(ROOT, CONFIGURE_ACTION_PATH),
      'utf8',
    );
    expect(configureAction).toContain("shell: 'powershell'");
    const autocrlfStep = getWorkflowStep(
      windowsJob,
      'Disable Git CRLF conversion (self-hosted)',
    );
    expect(autocrlfStep).toContain(
      "if: \"${{ needs.classify_pr.outputs.skip_ci != 'true' && runner.environment == 'self-hosted' }}\"",
    );

    // Repository-local `./` actions resolve from the job workspace, so the
    // checkout must precede them or a fresh runner fails before checking out;
    // autocrlf is turned off before the checkout itself (belt-and-braces
    // alongside .gitattributes' eol=lf) so even a freshly provisioned machine
    // checks out LF-only files.
    // リポジトリ内の `./` アクションはジョブのワークスペースから解決されるので、チェックアウトがそれより
    // 先でなければならない（さもないと新しいランナーはチェックアウト前に失敗する）。autocrlf
    // （改行コードの自動変換）はチェックアウト自体より前に無効化する（.gitattributes の eol=lf と併せた
    // 二重の安全策）ので、新しく用意したマシンでも LF のみのファイルがチェックアウトされる。
    const windowsCheckoutIndex = windowsJob.indexOf("name: 'Checkout'");
    const autocrlfIndex = windowsJob.indexOf(
      'git config --global core.autocrlf false',
    );
    const configureUseIndex = windowsJob.indexOf(
      "uses: './.github/actions/configure-windows-runner'",
    );
    const redirectTempIndex = windowsJob.indexOf(
      "name: 'Point temp at a short-alias-free directory'",
    );
    const hostedNodeIndex = windowsJob.indexOf('actions/setup-node@');
    const selfHostedNodeIndex = windowsJob.indexOf(
      "uses: './.github/actions/self-hosted-node'",
    );
    const verifyTempIndex = windowsJob.indexOf(
      "name: 'Verify temp paths carry no short alias'",
    );
    const installIndex = windowsJob.indexOf("name: 'Install dependencies'");
    const guardUseIndex = windowsJob.indexOf(
      "uses: './.github/actions/verify-checkout-head'",
    );
    expect(windowsCheckoutIndex).toBeGreaterThanOrEqual(0);
    expect(autocrlfIndex).toBeGreaterThanOrEqual(0);
    expect(autocrlfIndex).toBeLessThan(windowsCheckoutIndex);
    expect(configureUseIndex).toBeGreaterThan(windowsCheckoutIndex);
    expect(redirectTempIndex).toBeGreaterThan(configureUseIndex);
    expect(redirectTempIndex).toBeLessThan(hostedNodeIndex);
    expect(redirectTempIndex).toBeLessThan(selfHostedNodeIndex);
    expect(redirectTempIndex).toBeLessThan(
      windowsJob.indexOf("name: 'Run tests and generate reports'"),
    );
    expect(verifyTempIndex).toBeGreaterThan(hostedNodeIndex);
    expect(verifyTempIndex).toBeGreaterThan(selfHostedNodeIndex);
    expect(verifyTempIndex).toBeLessThan(installIndex);
    expect(guardUseIndex).toBeGreaterThan(windowsCheckoutIndex);
    expect(configureUseIndex).toBeLessThan(guardUseIndex);
    for (const line of [
      '"TEMP=$env:RUNNER_TEMP"',
      '"TMP=$env:RUNNER_TEMP"',
      '"LC_ALL=C.UTF-8"',
    ]) {
      expect(configureAction).toContain(
        `${line} | Out-File -FilePath $env:GITHUB_ENV -Encoding utf8 -Append`,
      );
    }
    expect(configureAction).toContain(
      "$gitBash = 'C:\\Program Files\\Git\\bin'",
    );
    expect(configureAction).toContain('Test-Path $gitBash');
    expect(configureAction).toContain(
      '$gitBash | Out-File -FilePath $env:GITHUB_PATH -Encoding utf8 -Append',
    );
    // The runner-validation smoke must consume the same action, or it
    // validates a different configuration than the gate actually uses.
    // ランナー検証用のスモークも同じアクションを使わなければならない。さもないと、ゲートが実際に使うのとは
    // 別の構成を検証することになる。
    const smokeWorkflow = readFileSync(
      path.join(ROOT, '.github/workflows/windows-runner-smoke.yml'),
      'utf8',
    );
    expect(smokeWorkflow).toContain(
      "uses: './.github/actions/configure-windows-runner'",
    );
    expect(smokeWorkflow).toContain('npm run test:ci');
    expect(smokeWorkflow).not.toContain(
      'npm run test:ci --workspaces --if-present',
    );
    // Same ordering as the gate: autocrlf off before the checkout, the `./`
    // configure action after it.
    // ゲートと同じ順序: autocrlf の無効化はチェックアウトより前、`./` の configure アクションはその後。
    const smokeCheckoutIndex = smokeWorkflow.indexOf("name: 'Checkout'");
    const smokeAutocrlfIndex = smokeWorkflow.indexOf(
      'git config --global core.autocrlf false',
    );
    expect(smokeCheckoutIndex).toBeGreaterThanOrEqual(0);
    expect(smokeAutocrlfIndex).toBeGreaterThanOrEqual(0);
    expect(smokeAutocrlfIndex).toBeLessThan(smokeCheckoutIndex);
    expect(
      smokeWorkflow.indexOf(
        "uses: './.github/actions/configure-windows-runner'",
      ),
    ).toBeGreaterThan(smokeCheckoutIndex);
    // The smoke runs behind the same caching egress proxy as the gate, so it
    // takes the same stale-checkout guard, pinned to the dispatched head.
    // スモークはゲートと同じキャッシュ付き外向きプロキシの後ろで動くので、同じ古いチェックアウト用の
    // ガードを、起動時の head に固定して使う。
    expect(
      smokeWorkflow.indexOf("uses: './.github/actions/verify-checkout-head'"),
    ).toBeGreaterThan(smokeCheckoutIndex);
    expect(smokeWorkflow).toContain("expected_sha: '${{ github.sha }}'");
    // The smoke is self-hosted-only, so it must take the same Node path as
    // the gate's self-hosted side: the pre-installed Node, never a nodejs.org
    // download the ECS egress proxy cannot reach.
    // スモークは自前ランナー専用なので、ゲートの自前ランナー側と同じ Node の経路を取らなければならない:
    // 事前インストール済みの Node を使い、ECS の外向きプロキシが届かない nodejs.org からのダウンロードは決してしない。
    expect(smokeWorkflow).toContain(
      "uses: './.github/actions/self-hosted-node'",
    );
    expect(smokeWorkflow).not.toContain('actions/setup-node');
    // The gate's run steps inherit ci.yml's workflow-level bash default, so
    // the smoke must execute these commands under the same shell; a
    // powershell pin there would validate a shell the gate never runs.
    // ゲートの run ステップは ci.yml のワークフロー全体の既定である bash を引き継ぐので、スモークも
    // これらのコマンドを同じシェルで実行しなければならない。そこで powershell を指定すると、ゲートが
    // 決して使わないシェルを検証することになる。
    const smokeJob = getWorkflowJob(smokeWorkflow, 'validate');
    for (const stepName of [
      'Configure persistent npm cache (self-hosted)',
      'Configure npm for rate limiting',
      'Install dependencies',
      'Run tests and generate reports',
    ]) {
      expect(getWorkflowStep(smokeJob, stepName)).toContain("shell: 'bash'");
    }
    // Both workflows declare the persistent npm cache step; the gate's
    // self-hosted path exports NPM_CONFIG_CACHE for every later npm command.
    // 両ワークフローとも永続 npm キャッシュのステップを宣言している。ゲートの自前ランナー経路では、
    // 以降のすべての npm コマンドのために NPM_CONFIG_CACHE を公開する。
    expect(
      getWorkflowStep(smokeJob, 'Configure persistent npm cache (self-hosted)'),
    ).toContain('NPM_CONFIG_CACHE=');
    const gateNpmCache = getWorkflowStep(
      windowsJob,
      'Configure persistent npm cache (self-hosted)',
    );
    expect(gateNpmCache).toContain(
      "if: \"${{ needs.classify_pr.outputs.skip_ci != 'true' && runner.environment == 'self-hosted' }}\"",
    );
    expect(gateNpmCache).toContain('NPM_CONFIG_CACHE=');

    // Node split: hosted runners download Node, self-hosted runners reuse
    // their pre-installed one: fail loud when Node is missing, warn when the
    // major is not 22.
    // Node の分岐: ホスト型ランナーは Node をダウンロードし、自前ランナーは事前インストール済みのものを再利用する。
    // Node が無ければ大きな音を立てて失敗し、メジャーバージョンが 22 でなければ警告する。
    const hostedSetup = getWorkflowStep(
      windowsJob,
      'Set up Node.js 22.x (hosted)',
    );
    expect(hostedSetup).toContain(
      "if: \"${{ needs.classify_pr.outputs.skip_ci != 'true' && runner.environment != 'self-hosted' }}\"",
    );
    const selfHostedNode = getWorkflowStep(
      windowsJob,
      'Use pre-installed Node.js (self-hosted)',
    );
    expect(selfHostedNode).toContain(
      "if: \"${{ needs.classify_pr.outputs.skip_ci != 'true' && runner.environment == 'self-hosted' }}\"",
    );
    expect(selfHostedNode).toContain(
      "uses: './.github/actions/self-hosted-node'",
    );
    const nodeAction = readFileSync(path.join(ROOT, NODE_ACTION_PATH), 'utf8');
    expect(nodeAction).toContain('if ! command -v node >/dev/null 2>&1; then');
    expect(nodeAction).toContain('exit 1');
    expect(nodeAction).toContain(
      'if [[ "$(node -p \'process.versions.node.split(".")[0]\')" != "22" ]]; then',
    );
    expect(nodeAction).toContain('::warning::Expected Node 22.x but found');
  });

  // 【補足】scripts/tests/vitest.config.ts の Windows 用除外リストに、インストーラーの 2 つの
  // テストファイルが入っていないこと。
  it('keeps both installer files out of the win32 exclude list', () => {
    // install-script.test.js is the only home of the nine Windows installer
    // end-to-end cases; excluding it on win32 would silently drop coverage
    // docs/design/windows-ecs-ci-validation.md declares required.
    // install-script.test.js は Windows インストーラーの 9 つの E2E ケースの唯一の置き場所。win32 で除外すると、
    // docs/design/windows-ecs-ci-validation.md が必須と定めている検証範囲が黙って失われる。
    const scriptSuiteConfig = readFileSync(
      path.join(ROOT, 'scripts/tests/vitest.config.ts'),
      'utf8',
    );
    expect(scriptSuiteConfig).not.toContain(
      "'scripts/tests/install-script.test.js'",
    );
    expect(scriptSuiteConfig).not.toContain(
      "'scripts/tests/opentui-preview-install.test.js'",
    );
  });

  // 【補足】Linux 側の各ジョブも、自前ランナーでは共通の Node 事前確認アクションを、正しい条件で使うこと。
  it('pins the shared Node preflight wiring on the Linux gates', () => {
    const workflow = readFileSync(
      path.join(ROOT, '.github/workflows/ci.yml'),
      'utf8',
    );

    // The Windows gate and the smoke workflow are pinned above; these three
    // call sites must be pinned too, or a revert to the inline pre-PR script
    // keeps the suite green and only surfaces when a self-hosted machine
    // lacks Node on PATH and runs without the preflight's fail-fast error.
    // Windows ゲートとスモークのワークフローは上で固定済み。こちらの呼び出し箇所も固定しないと、PR 以前の
    // インラインスクリプトに戻されてもテストは緑のままで、自前マシンの PATH に Node が無く、事前確認の
    // 即時失敗エラーも無いまま動いたときに初めて問題が表面化する。
    const nodeCalls = {
      test: getWorkflowStep(
        getWorkflowJob(workflow, 'test'),
        'Use pre-installed Node.js (self-hosted)',
      ),
      web_shell_e2e_smoke: getWorkflowStep(
        getWorkflowJob(workflow, 'web_shell_e2e_smoke'),
        'Use pre-installed Node.js (self-hosted)',
      ),
      integration_cli: getWorkflowStep(
        getWorkflowJob(workflow, 'integration_cli'),
        'Use pre-installed Node.js (self-hosted)',
      ),
      integration_no_ak: getWorkflowStep(
        getWorkflowJob(workflow, 'integration_no_ak'),
        'Use pre-installed Node.js (self-hosted)',
      ),
    };
    for (const [jobName, call] of Object.entries(nodeCalls)) {
      expect(call, `${jobName} must use the shared Node preflight`).toContain(
        "uses: './.github/actions/self-hosted-node'",
      );
    }
    expect(nodeCalls.test).toContain(
      "if: \"${{ needs.classify_pr.outputs.skip_ci != 'true' && steps.ci_profile.outputs.ci_profile == 'full' && runner.environment == 'self-hosted' }}\"",
    );
    for (const jobName of ['web_shell_e2e_smoke', 'integration_cli']) {
      expect(nodeCalls[jobName]).toContain(
        'if: "${{ runner.environment == \'self-hosted\' }}"',
      );
    }
    expect(nodeCalls.integration_no_ak).toContain(
      "if: \"${{ steps.ci_profile.outputs.ci_profile == 'full' && runner.environment == 'self-hosted' }}\"",
    );
  });

  // 【補足】Web Shell の E2E スモーク用ブラウザ（Playwright の Chromium/WebKit）の導入方法。ホスト型では
  // --with-deps で OS ライブラリも入れ、自前プールではライブラリ不足が検出された時だけ sudo -n
  // （パスワード入力を求めない）で apt のロック待ち付きで入れること。イメージに焼き込み済みならスキップすること。
  it('installs Playwright system dependencies on hosted runners, and on pool hosts only when missing', () => {
    const workflow = readFileSync(
      path.join(ROOT, '.github/workflows/ci.yml'),
      'utf8',
    );
    const webShellJob = getWorkflowJob(workflow, 'web_shell_e2e_smoke');

    // The lane still takes its runner from the classifier, so an untrusted
    // fork PR cannot reach a self-hosted host; the architecture override it
    // applies on top is pinned in scripts/tests/ci-platform-lanes.test.js.
    // このレーンは依然として分類器からランナーを受け取るので、信頼できないフォーク PR は自前ホストに届かない。
    // その上に適用するアーキテクチャの上書きは scripts/tests/ci-platform-lanes.test.js で固定している。
    expect(webShellJob).toMatch(
      /runs-on: .*needs\.classify_pr\.outputs\.ubuntu_runner/,
    );
    const hostedInstall = getWorkflowStep(
      webShellJob,
      'Install Playwright Chromium and WebKit (hosted)',
    );
    const selfHostedInstall = getWorkflowStep(
      webShellJob,
      'Install Playwright Chromium and WebKit (self-hosted)',
    );

    expect(hostedInstall).toContain(
      'node node_modules/playwright/cli.js install --with-deps chromium webkit',
    );
    expect(selfHostedInstall).toContain(
      'node node_modules/playwright/cli.js install chromium webkit',
    );
    expect(selfHostedInstall).not.toContain('install --with-deps chromium');
    // Pool hosts lacked WebKit's libraries: install them once per host, gated
    // on Playwright's own validation, without prompting or racing apt locks.
    // プールのホストには WebKit のライブラリが無かった: Playwright 自身の検証結果を条件に、ホストごとに
    // 1 回だけ、対話プロンプトも apt ロックの競合もなくインストールする。
    expect(selfHostedInstall).toContain(
      'if grep -q \'Host system is missing dependencies\' "${install_log}"; then',
    );
    expect(selfHostedInstall).toContain('DPkg::Lock::Timeout');
    expect(selfHostedInstall).toContain(
      'sudo -n env APT_CONFIG="${apt_config}" "$(command -v node)" node_modules/playwright/cli.js install-deps chromium webkit',
    );
    for (const step of [hostedInstall, selfHostedInstall]) {
      expect(step).toContain(
        "nested_cli='node_modules/@playwright/test/node_modules/playwright/cli.js'",
      );
      expect(step).toContain('node "${nested_cli}" install chromium webkit');
      // The disposable pool image bakes Chromium and its system libraries and
      // is what sets PLAYWRIGHT_BROWSERS_PATH; its root-owned tree cannot even
      // be verified by a job's own install (playwright writes a lock and a
      // `.links` entry before it checks what is present), so every install
      // site skips on that env instead of failing.
      // 使い捨てのプールイメージは Chromium とそのシステムライブラリを焼き込んでおり、PLAYWRIGHT_BROWSERS_PATH
      // を設定するのもそのイメージ。そのツリーは root 所有なので、ジョブ自身のインストールでは検証すら
      // できない（playwright は存在確認の前にロックと `.links` エントリを書き込むため）。そのため各インストール
      // 箇所は失敗せず、その環境変数があればスキップする。
      // 【補足】nested_cli は @playwright/test が内部に持つ別版の playwright。両方のリビジョン用に
      // ブラウザを入れないと、テストランナー側がブラウザを見つけられない。
      expect(step).toContain('if [ -n "${PLAYWRIGHT_BROWSERS_PATH:-}" ]; then');
      expect(step).toContain(
        "echo 'browsers baked into the image, skipping install'",
      );
    }
  });

  // 【補足】夜間 E2E（e2e.yml）のブラウザ回帰ゲートでも、2 つの Playwright リビジョン両方にブラウザを入れること。
  it('installs Chromium and WebKit for both Playwright revisions in the nightly browser gate', () => {
    const workflow = readFileSync(
      path.join(ROOT, '.github/workflows/e2e.yml'),
      'utf8',
    );
    const browserJob = getWorkflowJob(workflow, 'web-shell-browser-regression');
    const install = getWorkflowStep(
      browserJob,
      'Install Playwright Chromium and WebKit',
    );

    expect(install).toContain(
      'node node_modules/playwright/cli.js install --with-deps chromium webkit',
    );
    expect(install).toContain(
      "nested_cli='node_modules/@playwright/test/node_modules/playwright/cli.js'",
    );
    expect(install).toContain('node "${nested_cli}" install chromium webkit');
  });
});

// The 8.3 alias this guard exists for (`C:\Users\RUNNER~1` realpathing to
// `C:\Users\runneradmin`) cannot be reproduced off Windows, but every
// decision the guard makes is a comparison between an env value and its
// realpath — and a symlink reproduces each of those on any platform. Run the
// real script rather than pinning its text: the case-insensitive comparison
// below is the whole point of the step, and a substring pin cannot tell a
// working comparison from a reverted one.
//
// 日本語
// このガードが対象とする 8.3 短縮名（`C:\Users\RUNNER~1` が realpath で `C:\Users\runneradmin` になる）は
// Windows 以外では再現できない。しかしガードの判定はすべて「環境変数の値とその realpath の比較」であり、
// シンボリックリンクを使えばそれぞれをどのプラットフォームでも再現できる。文字列を固定するのではなく本物の
// スクリプトを実行する: 下の大文字小文字を区別しない比較こそがこのステップの肝であり、部分文字列の固定では
// 正しく動く比較と元に戻された比較を見分けられない。
describe('Windows temp short-alias guard', () => {
  const workflow = readFileSync(
    path.join(ROOT, '.github/workflows/ci.yml'),
    'utf8',
  );
  const step = getWorkflowStep(
    getWorkflowJob(workflow, 'test_windows'),
    'Verify temp paths carry no short alias',
  );
  // The script is single-quoted throughout precisely so this stays a
  // delimiter-safe extraction.
  // スクリプトは全体をシングルクォートで書いているので、ここでダブルクォートを区切りに安全に抜き出せる。
  const match = /node -e "([^"]+)"/.exec(step);
  const script = match?.[1];

  // Invoked exactly as the workflow does: `node -e <script>`, no extra argv.
  // ワークフローとまったく同じく `node -e <script>` で、余分な引数なしに呼び出す。
  const runGuard = (env) =>
    execFileSync(
      process.execPath,
      ['-e', script],
      // Only TEMP/TMP may reach the guard: inheriting the ambient
      // environment would let the host's own temp decide the verdict.
      // stdio 'pipe' captures stderr too, so a failure's message reaches
      // the assertion instead of the test runner's console.
      // ガードに渡してよいのは TEMP/TMP だけ: 周囲の環境変数を引き継ぐと、ホスト自身の temp が判定を
      // 左右してしまう。stdio 'pipe' は stderr も捕捉するので、失敗時のメッセージがテストランナーの
      // コンソールではなくアサーションに届く。
      { env, encoding: 'utf8', stdio: 'pipe' },
    );

  // 【補足】正規表現での抜き出し自体が成功していること（失敗すると後続テストが意味をなさない）。
  it('extracts a runnable script from the workflow', () => {
    expect(script).toBeTruthy();
  });

  // 【補足】シンボリックリンクで 3 通り（一致 / 大文字小文字だけ違う / 別表記）を再現し、
  // それぞれ「通過 / 警告 / 失敗」になることを確認する。
  it.runIf(process.platform === 'linux')(
    'accepts, warns, or fails on the three ways an env path can meet its realpath',
    () => {
      const base = realpathSync(
        mkdtempSync(path.join(tmpdir(), 'temp-guard-')),
      );
      try {
        const canonical = path.join(base, 'runneradmin');
        mkdirSync(canonical);

        // 1. Alias-free: the env value already IS its realpath.
        // 1. 別名なし: 環境変数の値がすでに realpath そのもの。
        expect(() =>
          runGuard({ TEMP: canonical, TMP: canonical }),
        ).not.toThrow();

        // 2. Casing-only difference — the regression this guard had to stop
        // producing. On Windows realpath returns the on-disk casing, so this
        // is one directory under one spelling: warn, do not fail the lane.
        // 2. 大文字小文字だけが違う —— このガードが出さないようにしなければならなかった退行。Windows では
        // realpath はディスク上の表記を返すので、これは同じ表記の同じディレクトリ: 警告にとどめ、失敗させない。
        const casing = path.join(base, 'RUNNERADMIN');
        symlinkSync(canonical, casing);
        let stdout = '';
        expect(() => {
          stdout = runGuard({ TEMP: casing, TMP: casing });
        }).not.toThrow();
        expect(stdout).toContain('::warning::');
        expect(stdout).toContain('only by casing');

        // 3. A genuine second spelling, as the 8.3 alias produces: fail.
        // 3. 8.3 短縮名が生むような、本当に別の表記: 失敗させる。
        const alias = path.join(base, 'RUNNER~1');
        symlinkSync(canonical, alias);
        expect(() => runGuard({ TEMP: alias, TMP: alias })).toThrow(
          /carries a short alias/,
        );
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    },
  );

  // 【補足】TEMP と TMP を個別に検査していること（片方だけ短縮名のケース）。
  it.runIf(process.platform === 'linux')(
    'checks each temp key on its own, so the loop cannot drop one',
    () => {
      const base = realpathSync(
        mkdtempSync(path.join(tmpdir(), 'temp-guard-')),
      );
      try {
        const canonical = path.join(base, 'runneradmin');
        mkdirSync(canonical);
        const alias = path.join(base, 'RUNNER~1');
        symlinkSync(canonical, alias);

        // Every case above hands both keys the same value, so a guard loop
        // narrowed to one key still passes all of them. Only a split pairing
        // pins that the second key is visited at all, and that the failure
        // names it.
        // 上のケースはすべて両方のキーに同じ値を渡すので、1 つのキーしか見ないように狭められたループでも
        // 全部通ってしまう。値を分けた組み合わせだけが、2 つ目のキーも確かに調べられ、失敗メッセージが
        // そのキー名を示すことを固定できる。
        expect(() => runGuard({ TEMP: canonical, TMP: alias })).toThrow(
          /TMP carries a short alias/,
        );
        expect(() => runGuard({ TEMP: alias, TMP: canonical })).toThrow(
          /TEMP carries a short alias/,
        );
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    },
  );

  // 【補足】TEMP/TMP が空のときは、分かりやすいメッセージで失敗すること。
  it('fails loudly when temp is unset instead of throwing on undefined', () => {
    // configure-windows-runner and the hosted redirect both set TEMP and TMP,
    // so an unset value means one of them stopped running — a clear message
    // beats realpathSync(undefined)'s TypeError.
    // configure-windows-runner とホスト型の付け替えはどちらも TEMP と TMP を設定するので、未設定はどちらかが
    // 動かなくなったことを意味する —— realpathSync(undefined) の TypeError より明確なメッセージの方がよい。
    expect(() => runGuard({ TEMP: '', TMP: '' })).toThrow(/TEMP is not set/);
  });

  // 【補足】失敗メッセージに `::error::` が付くこと（GitHub Actions のワークフローコマンド）。
  it('annotates an unset temp so the failure reaches the check UI', () => {
    // A bare console.error leaves the run reporting only "Process completed
    // with exit code 1". The `::error::` prefix is what GitHub turns into an
    // annotation attached to the check — the same channel the
    // hosted-process-suite step in this workflow already uses.
    // 素の console.error だと、実行結果には「Process completed with exit code 1」しか残らない。
    // `::error::` 接頭辞を付けると、GitHub がチェックに付く注釈（annotation）に変換してくれる —— この
    // ワークフローの hosted-process-suite ステップがすでに使っているのと同じ経路。
    let err;
    try {
      runGuard({ TEMP: '', TMP: '' });
    } catch (e) {
      err = e;
    }
    expect(err).toBeDefined();
    expect(err.stderr).toContain('::error::');
    expect(err.stderr).toContain('TEMP is not set');
  });

  // 【補足】短縮名を検出した場合の失敗メッセージにも `::error::` 注釈が付くこと。
  it.runIf(process.platform === 'linux')(
    'annotates a short alias so the failure reaches the check UI',
    () => {
      const base = realpathSync(
        mkdtempSync(path.join(tmpdir(), 'temp-guard-')),
      );
      try {
        const canonical = path.join(base, 'runneradmin');
        mkdirSync(canonical);
        const alias = path.join(base, 'RUNNER~1');
        symlinkSync(canonical, alias);

        let err;
        try {
          runGuard({ TEMP: alias, TMP: alias });
        } catch (e) {
          err = e;
        }
        expect(err).toBeDefined();
        expect(err.stderr).toContain('::error::');
        expect(err.stderr).toContain('TEMP carries a short alias');
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    },
  );
});
