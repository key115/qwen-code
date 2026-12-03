/**
 * Terminal-Bench Integration Tests
 *
 * Tests qwen-code integration with terminal-bench tasks
 * using both oracle (for debugging) and qwen-code agents
 *
 * Manual-only: excluded from the integration vitest config and not run by
 * any CI job. Changes to this file are ungated; run it locally with
 * `npm run test:terminal-bench`.
 *
 * 日本語
 * Terminal-Bench 統合テスト。
 *
 * terminal-bench のタスクを使って qwen-code との連携を検証する。oracle エージェント
 * （デバッグ用: 模範解答 solution.sh をそのまま実行する）と qwen-code エージェントの両方で試す。
 *
 * 手動実行専用: integration 用の vitest 設定から除外されており、どの CI ジョブでも実行されない。
 * このファイルの変更は CI でゲートされないので、ローカルで `npm run test:terminal-bench` を実行して確認する。
 */

// 【補足】このファイルの役割:
// - terminal-bench（`tb` CLI。Docker コンテナ内でエージェントに課題を解かせ、pytest で採点する
//   ベンチマーク基盤）を子プロセスとして起動し、結果の results.json を検証する。
// - タスク定義は ci-tasks/<タスクID>/（task.yaml, Dockerfile, solution.sh, tests/test_outputs.py）。
// - qwen-code エージェントは qwen_code.py の QwenCodeAgent（Python）で、`--agent-import-path` で指定する。
//   コンテナ内には qwen-code-setup.sh.j2 で npm から qwen-code がインストールされる。
// - 実際の LLM（OPENAI_API_KEY 等）を使うため、実行には API キーと Docker、uv が必要。
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { TestRig } from '../test-helper.js';
import { execSync, spawn } from 'child_process';
import { existsSync, mkdirSync, readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

// 【補足】ESM では CommonJS の __dirname が無いため、import.meta.url から自前で求めている。
const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = join(__dirname, '..');

describe('terminal-bench integration', () => {
  const rig = new TestRig();
  // Use local ci-tasks directory for self-contained tests （自己完結したテストにするため、ローカルの ci-tasks ディレクトリを使う）
  const ciTasksPath = join(__dirname, 'ci-tasks');

  // Single timeout source (minutes), defaults to workflow's 30 minutes （タイムアウト値（分）の唯一の設定元。既定はワークフローと同じ 30 分）
  const DEFAULT_TIMEOUT_MINUTES = Number(
    process.env['TB_TIMEOUT_MINUTES'] || '30',
  );
  const DEFAULT_TIMEOUT_MS = DEFAULT_TIMEOUT_MINUTES * 60 * 1000;

  // Use the integration test directory set by globalSetup.ts if available,
  // otherwise create our own in .integration-tests
  // 日本語: globalSetup.ts が設定した統合テスト用ディレクトリがあればそれを使い、
  // 無ければ .integration-tests 配下に自前で作る。
  const integrationTestsDir = join(rootDir, '.integration-tests');
  const baseRunDir =
    process.env['INTEGRATION_TEST_FILE_DIR'] ||
    join(integrationTestsDir, `${Date.now()}`);

  // Create a subdirectory for terminal-bench tests within the run directory （実行ディレクトリ内に terminal-bench 用のサブディレクトリを作る）
  const outputBase = join(baseRunDir, 'terminal-bench-output');

  // 【補足】全テストの前に 1 回だけ: 出力先の作成と、tb コマンドが無ければ uv でインストールする。
  beforeAll(async () => {
    // Ensure integration tests directory exists （統合テスト用ディレクトリが存在することを保証する）
    if (!existsSync(integrationTestsDir)) {
      mkdirSync(integrationTestsDir, { recursive: true });
    }

    // Create output directory for this test run （今回のテスト実行用の出力ディレクトリを作る）
    mkdirSync(outputBase, { recursive: true });

    // Log output directory for debugging （デバッグ用に出力ディレクトリを表示する）
    if (
      process.env['VERBOSE'] === 'true' ||
      process.env['KEEP_OUTPUT'] === 'true'
    ) {
      console.log(`\nTerminal-bench test output directory: ${outputBase}`);
    }

    // Check if terminal-bench is installed （terminal-bench がインストール済みか確認する）
    try {
      execSync('tb --help', { stdio: 'ignore' });
    } catch {
      console.log('Installing terminal-bench...');
      // Use uv tool install for terminal-bench （uv tool install で terminal-bench を入れる）
      try {
        execSync('uv tool install --python 3.12 terminal-bench');
        // Add uv tools to PATH for this process （このプロセスの PATH に uv のツールディレクトリを追加する）
        process.env['PATH'] =
          `${process.env['HOME']}/.local/bin:${process.env['PATH']}`;
      } catch (installError) {
        console.error('Failed to install terminal-bench:', installError);
        throw new Error(
          'terminal-bench installation failed. Please run: uv tool install terminal-bench',
        );
      }
    }
  });

  afterAll(async () => {
    await rig.cleanup();

    // Note: Cleanup of the main integration test directory is handled by globalSetup.ts
    // We only clean up our subdirectory if needed for specific reasons
    // 日本語: 注意: 統合テストのメインディレクトリの後片付けは globalSetup.ts が行う。
    // ここで自分のサブディレクトリを消すのは、特別な理由がある場合だけ。
  });

  // Test configuration for different tasks （タスクごとのテスト設定）
  // 【補足】`as const` を付けると配列の要素型が string ではなくリテラル型の
  // ユニオン（'hello-world' | 'swe-bench-astropy-1'）になり、読み取り専用のタプルとして扱われる。
  // 【注意】ci-tasks/ には hello-world しか無いので、swe-bench-astropy-1 は環境変数で絞り込まないと失敗しうる【推測】。
  const baseTestTasks = ['hello-world', 'swe-bench-astropy-1'] as const;

  // Allow CI to select a specific task (or a subset) via env var （CI が環境変数で特定のタスク（またはその一部）を選べるようにする）
  const envTaskId = process.env['TB_TASK_ID'];
  const envTaskIds = process.env['TB_TASK_IDS']; // comma-separated list （カンマ区切りのリスト）

  let testTasks = [...baseTestTasks];
  if (envTaskId || envTaskIds) {
    const selected = (envTaskIds || envTaskId || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    // Set<string>, not Set<of the literal union>: the whole point is to test
    // arbitrary env-supplied ids for membership.
    // 日本語: リテラル型のユニオンではなく Set<string> にしている。目的は、環境変数で渡された
    // 任意の ID が含まれているかを調べることだから（ユニオン型だと has() に任意の string を渡せない）。
    const available = new Set<string>(baseTestTasks);
    const unknown = selected.filter((s) => !available.has(s));
    if (unknown.length > 0) {
      throw new Error(
        `Unknown TB task id(s): ${unknown.join(', ')}. Available: ${[...available].join(', ')}`,
      );
    }

    testTasks = baseTestTasks.filter((t) => selected.includes(t));

    if (testTasks.length === 0) {
      throw new Error('No tasks selected via TB_TASK_ID/TB_TASK_IDS.');
    }
  }

  // 【補足】describe.each はタスク ID ごとに同じテスト群を生成する（%s にタスク ID が入る）。
  // 各タスクについて、1) oracle エージェント（基盤自体が正しく動くかの確認）、
  // 2) qwen-code エージェント（実際の LLM で解けるか）の 2 つを検証する。
  describe.each(testTasks)('Task: %s', (taskId) => {
    it(
      `should complete ${taskId} task with oracle agent`,
      async () => {
        await rig.setup(`terminal-bench-oracle-${taskId}`);

        const outputPath = join(outputBase, `oracle-${taskId}`);

        // Check if ci-tasks exists （ci-tasks が存在するか確認する）
        if (!existsSync(ciTasksPath)) {
          console.error(`CI tasks directory does not exist: ${ciTasksPath}`);
          throw new Error(
            'CI tasks not found. Please ensure ci-tasks directory is present.',
          );
        }

        // Run oracle agent on the task using ci-tasks dataset (non-blocking) （ci-tasks データセットで oracle エージェントを実行する（ブロッキングしない））
        const args = [
          'run',
          '--agent',
          'oracle',
          '--dataset-path',
          ciTasksPath,
          '--task-id',
          taskId,
          '--output-path',
          outputPath,
          '--n-concurrent',
          '1',
        ];

        try {
          // 【補足】spawn した子プロセスの stdout/stderr を貯め、終了コードで resolve/reject する
          // Promise に包んでいる。execSync と違いイベントループを止めないので、タイムアウト処理も動く。
          const result = await new Promise<string>((resolve, reject) => {
            let stdout = '';
            let stderr = '';

            const child = spawn('tb', args, { env: { ...process.env } });

            child.stdout?.on('data', (data) => {
              stdout += data.toString();
            });

            child.stderr?.on('data', (data) => {
              stderr += data.toString();
            });

            // 【補足】下の行末コメントの訳: 1 分の余裕を残す（vitest 側のタイムアウトより先にここで止める）。
            const to = setTimeout(
              () => {
                child.kill();
                reject(new Error(`Process timeout for ${taskId}`));
              },
              Math.max(60_000, DEFAULT_TIMEOUT_MS - 60_000),
            ); // Leave 1 minute buffer （1 分の余裕を残す）

            child.on('close', (code) => {
              clearTimeout(to);
              if (code !== 0) {
                console.error(
                  `oracle agent failed for ${taskId} with stderr:`,
                  stderr,
                );
                reject(
                  new Error(`Process exited with code ${code}: ${stderr}`),
                );
              } else {
                resolve(stdout);
              }
            });

            child.on('error', (error) => {
              clearTimeout(to);
              console.error('Failed to start process:', error);
              reject(error);
            });
          });

          // Check if the run succeeded （実行が成功したか確認する）
          expect(result).toContain('Results Summary');

          // Check if results file was created
          // 日本語: 結果ファイルが作成されたか確認する。
          // terminal-bench はタイムスタンプ付きのサブディレクトリに結果を書き出す。
          // Terminal-bench creates results in a timestamped subdirectory
          const dirs = execSync(`ls -d ${outputPath}/*/`, { encoding: 'utf-8' })
            .trim()
            .split('\n');
          const latestDir = dirs[dirs.length - 1]; // Get the latest run directory （最新の実行ディレクトリを取得）
          const resultsFile = join(latestDir, 'results.json');

          expect(existsSync(resultsFile)).toBe(true);

          const results = JSON.parse(readFileSync(resultsFile, 'utf-8'));
          // 【補足】行末コメントの訳: oracle は模範解答を実行するので必ず成功するはず。
          expect(results.accuracy).toBe(1.0); // Oracle should always succeed （oracle は常に成功するはず）
          expect(results.n_resolved).toBe(1);
          expect(results.n_unresolved).toBe(0);
        } catch (error) {
          console.error(`Oracle agent failed for ${taskId}:`, error);
          throw error;
        }
      },
      DEFAULT_TIMEOUT_MS,
    );

    it(
      `should complete ${taskId} task with qwen-code agent`,
      async () => {
        await rig.setup(`terminal-bench-qwen-${taskId}`);

        const outputPath = join(outputBase, `qwen-${taskId}`);

        // Check if API key is available （API キーが使えるか確認する）
        const apiKey = process.env['OPENAI_API_KEY'];
        if (!apiKey) {
          throw new Error(
            'OPENAI_API_KEY environment variable is not set. This test requires an API key to run the qwen-code agent.',
          );
        }

        // Run qwen-code agent using spawn to avoid blocking event loop （イベントループを止めないよう spawn で qwen-code エージェントを実行する）
        const args = [
          'run',
          '--agent-import-path',
          'integration-tests.terminal-bench.qwen_code:QwenCodeAgent',
          // 【補足】--agent-kwarg は QwenCodeAgent.__init__ の kwargs に渡る（api_key, version）。
          '--agent-kwarg',
          `api_key=${apiKey}`,
          '--agent-kwarg',
          `version=${process.env['QWEN_CODE_VERSION'] || 'latest'}`,
          '--dataset-path',
          ciTasksPath,
          '--task-id',
          taskId,
          '--output-path',
          outputPath,
          '--n-concurrent',
          '1',
        ];

        const env = {
          ...process.env,
          OPENAI_API_KEY: apiKey,
          OPENAI_MODEL: process.env['OPENAI_MODEL'] || 'qwen3-coder-plus',
          OPENAI_BASE_URL:
            process.env['OPENAI_BASE_URL'] ||
            'https://dashscope.aliyuncs.com/compatible-mode/v1',
        };

        // Use spawn with promise to avoid blocking （ブロックしないよう、spawn を Promise で包む）
        const result = await new Promise<string>((resolve, reject) => {
          let stdout = '';
          let stderr = '';

          const child = spawn('tb', args, { env });

          child.stdout?.on('data', (data) => {
            stdout += data.toString();
          });

          child.stderr?.on('data', (data) => {
            stderr += data.toString();
          });

          child.on('close', (code) => {
            if (code !== 0) {
              console.error(
                `qwen-code agent failed for ${taskId} with stderr:`,
                stderr,
              );
              reject(new Error(`Process exited with code ${code}: ${stderr}`));
            } else {
              resolve(stdout);
            }
          });

          child.on('error', (error) => {
            console.error('Failed to start process:', error);
            reject(error);
          });

          // Set timeout based on task （タスクに応じたタイムアウトを設定する）
          // 【補足】下の行末コメントの訳: 1 分の余裕を残す。
          // oracle 側と違い clearTimeout していないが、Promise は一度確定すると再度 reject されても無視される。
          setTimeout(
            () => {
              child.kill();
              reject(new Error(`Process timeout for ${taskId}`));
            },
            Math.max(60_000, DEFAULT_TIMEOUT_MS - 60_000),
          ); // Leave 1 minute buffer （1 分の余裕を残す）
        }).catch((error) => {
          // This is expected if API key is not configured correctly （API キーの設定が正しくない場合はここに来るのが想定どおり）
          if (error instanceof Error && error.message?.includes('API')) {
            console.warn('API configuration issue - skipping test');
            return '';
          }
          throw error;
        });

        if (!result) return; // Skip if API configuration issue （API 設定の問題ならスキップする）

        // Check if the run completed （実行が完了したか確認する）
        expect(result).toContain('Results Summary');

        // Check results file in timestamped subdirectory （タイムスタンプ付きサブディレクトリの結果ファイルを確認する）
        const dirs = execSync(`ls -d ${outputPath}/*/`, { encoding: 'utf-8' })
          .trim()
          .split('\n');
        const latestDir = dirs[dirs.length - 1];
        const resultsFile = join(latestDir, 'results.json');

        expect(existsSync(resultsFile)).toBe(true);

        const results = JSON.parse(readFileSync(resultsFile, 'utf-8'));
        // Check that the task actually completed successfully （タスクが実際に成功したことを確認する）
        // 【補足】下 2 行の行末コメントの訳: 少なくとも 1 タスクは解決されているはず / 正答率は 0 より大きいはず。
        expect(results).toHaveProperty('accuracy');
        expect(results.n_resolved).toBeGreaterThan(0); // At least one task should be resolved （少なくとも 1 タスクは解決されているはず）
        expect(results.accuracy).toBeGreaterThan(0); // Accuracy should be greater than 0 （正答率は 0 より大きいはず）
      },
      DEFAULT_TIMEOUT_MS,
    );
  });
});
