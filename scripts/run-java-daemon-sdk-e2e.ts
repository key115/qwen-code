// 【補足】このファイルの役割: Java SDK（packages/sdk-java/qwencode）が、本物の `qwen serve` デーモンに
// 対して正しく動くかを確かめる E2E テストのハーネス（テスト実行の土台）。
// .github/workflows/sdk-java.yml と release-sdk-java.yml から `npx tsx scripts/run-java-daemon-sdk-e2e.ts` で呼ばれる。
// 全体の流れ:
//   1. 一時ディレクトリにワークスペースとテスト用 HOME を作る
//   2. 本物の LLM の代わりにフェイク OpenAI サーバーを起動し、プロンプトごとに決まった応答を返す
//   3. バンドル済み dist/cli.js を `serve` モードでデーモンとして起動し、待受ポートを stdout から取得
//   4. Maven で Java 側の DaemonServeE2ETest を実行（接続先・トークン・各シナリオのプロンプトを環境変数で渡す）
//   5. 成否にかかわらず子プロセス・フェイクサーバー・一時ディレクトリを後片付けし、失敗をまとめて投げる
// トップレベル await を使っているため、ESM として tsx で実行される前提。
import { spawn, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  fakeToolCall,
  startFakeOpenAIServer,
} from '../integration-tests/fake-openai-server.js';

// This harness executes the root bundle, which `npm run build` does not refresh.
// Run `npm run build && npm run bundle` from the repository root first.
//
// 日本語
// このハーネスはルートのバンドル（dist/cli.js）を実行するが、`npm run build` ではバンドルは更新されない。
// 先にリポジトリのルートで `npm run build && npm run bundle` を実行しておくこと。
const root = process.cwd();
const cliBundle = path.join(root, 'dist', 'cli.js');
if (!existsSync(cliBundle)) {
  throw new Error(
    'Java daemon E2E requires dist/cli.js; run `npm run build && npm run bundle` from the repository root first.',
  );
}
// 【補足】以下の *Prompt 定数は「シナリオの合言葉」。Java テストはこれらを送信し、フェイクサーバーは
// 最新のユーザーメッセージにどれが含まれるかで応答を切り替える（下の startFakeOpenAIServer 参照）。
// expected は最終応答の本文で、Java 側がこれを受け取れたかを検証する。
// テスト用 HOME の settings.json ではフォローアップ提案を無効にし、余計なモデル呼び出しを防ぐ。
const temporary = mkdtempSync(path.join(tmpdir(), 'java-daemon-e2e-'));
const workspace = path.join(temporary, 'workspace');
const testHome = path.join(temporary, 'home');
const expected = 'java daemon e2e complete';
const deadlinePrompt = 'java daemon e2e deadline sentinel';
const cancelPrompt = 'java daemon e2e cancel sentinel';
const teardownPrompt = 'java daemon e2e teardown sentinel';
const directPrompt = 'java daemon e2e direct response';
const token = 'java-daemon-e2e-token';
const javaTestTimeoutMs = 5 * 60_000;
mkdirSync(workspace, { recursive: true });
mkdirSync(path.join(testHome, '.qwen'), { recursive: true });
writeFileSync(
  path.join(testHome, '.qwen', 'settings.json'),
  JSON.stringify({ ui: { enableFollowupSuggestions: false } }),
);

// 【補足】フェイク LLM の応答ロジック（最新のユーザーメッセージで分岐）:
//   - directPrompt   → ツールを使わず expected を即返す（セッション再利用の確認用）
//   - teardownPrompt → write_file ツール呼び出しを返す。Java 側はその許可待ち中にセッションを壊し、
//                      ファイルが書かれないこと（'must not be written'）と終端イベントの到達を確認する
//   - deadline/cancel → 永遠に解決しない Promise を返して応答を止め、締め切り（--prompt-deadline-ms）
//                      やキャンセルによる終了を発生させる
//   - それ以外       → 1 回目は write_file ツール呼び出し、ツール結果（role:"tool"）が履歴に
//                      入った 2 回目は expected を返す（プロンプト → ツール → 許可 → 完了の通常フロー）
const fake = await startFakeOpenAIServer(({ body }) => {
  const messageList = Array.isArray(body['messages']) ? body['messages'] : [];
  const latestUser = [...messageList]
    .reverse()
    .find(
      (message) =>
        typeof message === 'object' &&
        message !== null &&
        (message as Record<string, unknown>)['role'] === 'user',
    );
  const latestUserText = JSON.stringify(latestUser ?? {});
  if (latestUserText.includes(directPrompt)) {
    return { content: expected };
  }
  if (latestUserText.includes(teardownPrompt)) {
    return {
      toolCalls: [
        fakeToolCall('write_file', {
          file_path: path.join(workspace, 'teardown.txt'),
          content: 'must not be written',
        }),
      ],
    };
  }
  if (
    latestUserText.includes(deadlinePrompt) ||
    latestUserText.includes(cancelPrompt)
  ) {
    return new Promise<never>(() => {});
  }
  const messages = JSON.stringify(messageList);
  if (!messages.includes('"role":"tool"')) {
    return {
      toolCalls: [
        fakeToolCall('write_file', {
          file_path: path.join(workspace, 'created.txt'),
          content: 'created by Java daemon E2E',
        }),
      ],
    };
  }
  return { content: expected };
});

// 【補足】CI ランナーの環境変数から、プロキシ設定・各 LLM プロバイダーの設定・API キー/トークン/
// パスワードらしきものを取り除いたコピー。本物の認証情報が子プロセスに漏れたり、
// デーモンが本物の API やプロキシに接続してテスト結果が環境依存になるのを防ぐ。
const cleanEnvironment = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) =>
      !/^(https?|all)_proxy$/i.test(key) &&
      !/^(qwen|dashscope|openai|anthropic|google|gemini|azure|aws|vertex)_/i.test(
        key,
      ) &&
      !/(api_?key|token|secret|password|credentials?)$/i.test(key),
  ),
);
// 【補足】デーモン起動。--port 0 で OS に空きポートを選ばせ、--require-auth と QWEN_SERVER_TOKEN で
// トークン認証を必須にする。OPENAI_BASE_URL をフェイクサーバーに向けることで LLM 通信を差し替える。
// detached（Windows 以外）にすると子プロセスが独自のプロセスグループを持つので、後で
// process.kill(-pid) によって孫プロセスごとまとめて止められる。
const daemon = spawn(
  process.execPath,
  [
    cliBundle,
    'serve',
    '--port',
    '0',
    '--hostname',
    '127.0.0.1',
    // Keep the runner's host load out of the session contract assertions.
    // （CI ランナーのホスト負荷によって受付制限が掛かり、セッション契約の検証結果が左右されないようにする。）
    '--no-load-admission',
    '--require-auth',
    '--prompt-deadline-ms',
    '60000',
    '--workspace',
    workspace,
  ],
  {
    cwd: root,
    detached: process.platform !== 'win32',
    env: {
      ...cleanEnvironment,
      HOME: testHome,
      QWEN_HOME: path.join(testHome, '.qwen'),
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost',
      OPENAI_API_KEY: 'fake-key',
      OPENAI_BASE_URL: fake.baseUrl,
      OPENAI_MODEL: 'fake-model',
      QWEN_MODEL: 'fake-model',
      QWEN_SERVER_TOKEN: token,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  },
);

let stderr = '';
let javaTest: ChildProcess | undefined;
let receivedSignal: NodeJS.Signals | undefined;
daemon.stderr?.on('data', (chunk) => {
  stderr += chunk.toString();
});

// 【補足】SIGINT/SIGTERM（Ctrl+C や CI のキャンセル）を受けたら signalFailure を reject させる。
// 以降の待機処理はすべて Promise.race で signalFailure と競わせているので、シグナル受信時は
// 待機を即座に打ち切って後片付けに進める。シグナルは記録しておき、最後に自分自身へ再送して
// 呼び出し元に「シグナルで終了した」ことを正しく伝える。
let rejectSignal: (error: Error) => void = () => {};
const signalFailure = new Promise<never>((_resolve, reject) => {
  rejectSignal = reject;
});
const handleSignal = (signal: NodeJS.Signals) => {
  if (receivedSignal === undefined) {
    receivedSignal = signal;
    rejectSignal(new Error(`Java daemon E2E interrupted by ${signal}`));
  }
};
const handleSigint = () => handleSignal('SIGINT');
const handleSigterm = () => handleSignal('SIGTERM');
process.once('SIGINT', handleSigint);
process.once('SIGTERM', handleSigterm);

// 【補足】子プロセスツリーを段階的に停止する: まず SIGTERM で穏やかに止め、5 秒待っても残っていれば
// SIGKILL で強制終了し、それでも消えなければエラーにする（プロセスの取り残し検出）。
async function stopChild(child: ChildProcess, name: string): Promise<void> {
  if (!processTreeExists(child)) return;
  signalProcessTree(child, 'SIGTERM');
  if (await waitForProcessTreeExit(child, 5_000)) return;
  signalProcessTree(child, 'SIGKILL');
  if (!(await waitForProcessTreeExit(child, 5_000))) {
    throw new Error(`${name} process tree did not exit after SIGKILL`);
  }
}

// 【補足】プロセスツリーがまだ生きているか判定する。
// POSIX では process.kill(-pid, 0) が「プロセスグループ（負の pid）へのシグナル 0」で、実際には何も送らず
// 存在確認だけを行う。ESRCH（該当プロセス無し）なら全員終了済み。EPERM などは「存在する」とみなす。
// Windows にはプロセスグループが無いので、直接の子の終了状態だけを見る。
function processTreeExists(child: ChildProcess): boolean {
  if (child.pid === undefined) return false;
  if (process.platform === 'win32') {
    return child.exitCode === null && child.signalCode === null;
  }
  try {
    process.kill(-child.pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

async function waitForProcessTreeExit(
  child: ChildProcess,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (processTreeExists(child)) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return true;
}

// 【補足】POSIX ではプロセスグループ全体（デーモンが起動した孫プロセスや Maven の JVM を含む）に
// シグナルを送る。グループ送信が ESRCH 以外で失敗した場合や Windows では、直接の子だけに送る。
function signalProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform !== 'win32' && child.pid !== undefined) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
    }
  }
  child.kill(signal);
}

// 【補足】本体の失敗は runFailure に保持し、すぐには投げない。後片付けを必ず実行したうえで、
// 本体と後片付けの両方の失敗を AggregateError にまとめて報告するため（try/finally より詳細に扱える）。
let runFailure: unknown;
try {
  // 【補足】デーモンの起動待ち: stdout に「listening on http://127.0.0.1:<port>」が出たらそのポートで解決。
  // 15 秒のタイムアウト、起動エラー、早期終了、シグナル受信のいずれかで reject する。
  const port = await Promise.race([
    new Promise<number>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`daemon startup timed out\n${stderr}`)),
        15_000,
      );
      let output = '';
      daemon.stdout?.on('data', (chunk) => {
        output += chunk.toString();
        const match = output.match(/listening on http:\/\/127\.0\.0\.1:(\d+)/);
        if (!match) return;
        clearTimeout(timer);
        resolve(Number(match[1]));
      });
      daemon.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      daemon.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`daemon exited with ${code}\n${stderr}`));
      });
    }),
    signalFailure,
  ]);

  // 【補足】Java 側の E2E テストを Maven で実行する。-Dgroups=daemon-integration で JUnit のタグを
  // 指定し、-Dtest で DaemonServeE2ETest だけに絞る。デーモンの接続情報と各シナリオのプロンプトは
  // QWEN_DAEMON_E2E_* 環境変数で渡す（Java テストはこれらが無いと動かない／スキップされる）。
  javaTest = spawn(
    'mvn',
    [
      '--batch-mode',
      '--no-transfer-progress',
      '-Dgpg.skip=true',
      '-Dgroups=daemon-integration',
      '-Dtest=DaemonServeE2ETest',
      'test',
    ],
    {
      cwd: path.join(root, 'packages', 'sdk-java', 'qwencode'),
      detached: process.platform !== 'win32',
      env: {
        ...cleanEnvironment,
        QWEN_DAEMON_E2E_BASE_URL: `http://127.0.0.1:${port}`,
        QWEN_DAEMON_E2E_TOKEN: token,
        QWEN_DAEMON_E2E_WORKSPACE: workspace,
        QWEN_DAEMON_E2E_EXPECTED_TEXT: expected,
        QWEN_DAEMON_E2E_DEADLINE_PROMPT: deadlinePrompt,
        QWEN_DAEMON_E2E_CANCEL_PROMPT: cancelPrompt,
        QWEN_DAEMON_E2E_TEARDOWN_PROMPT: teardownPrompt,
        QWEN_DAEMON_E2E_DIRECT_PROMPT: directPrompt,
      },
      stdio: 'inherit',
    },
  );
  // 【補足】Maven の終了コード・5 分のタイムアウト・シグナル受信の 3 つを競わせる。
  // finally でタイマーを解除しないと、テスト完了後もタイマーがイベントループを生かし続けてしまう。
  let timeout: NodeJS.Timeout | undefined;
  const result = await Promise.race([
    new Promise<number | null>((resolve, reject) => {
      javaTest?.once('error', reject);
      javaTest?.once('exit', resolve);
    }),
    new Promise<never>((_resolve, reject) => {
      timeout = setTimeout(
        () =>
          reject(
            new Error(
              `Java daemon E2E Maven test timed out after ${javaTestTimeoutMs}ms`,
            ),
          ),
        javaTestTimeoutMs,
      );
    }),
    signalFailure,
  ]).finally(() => {
    if (timeout !== undefined) clearTimeout(timeout);
  });
  // 【補足】失敗時は調査しやすいよう、フェイクへのリクエスト数・デーモンの stderr・
  // デーモンのデバッグログ（テスト用 HOME 配下）をエラーメッセージに含める。
  if (result !== 0) {
    const logPath = path.join(
      testHome,
      '.qwen',
      'debug',
      'daemon',
      'daemon.log',
    );
    let daemonLog = '';
    try {
      daemonLog = readFileSync(logPath, 'utf8');
    } catch {
      daemonLog = '(daemon log unavailable)';
    }
    throw new Error(
      `Java E2E failed with ${result}; fake requests=${fake.requests.length}\n${stderr}\n${daemonLog}`,
    );
  }
  // 【補足】Maven が成功しても、フェイク LLM が一度も呼ばれていなければ、テストがスキップされただけ
  // （環境変数不足やタグ指定ミスなど）の「見せかけの成功」なので失敗扱いにする。
  if (fake.requests.length === 0) {
    throw new Error(
      'Java E2E completed without exercising the daemon model path; the integration tests may have been skipped',
    );
  }
} catch (error) {
  runFailure = error;
}

// 【補足】後片付け: Maven → デーモン → フェイクサーバーの順に停止し、シグナルハンドラーを外し、
// 一時ディレクトリを削除する（QWEN_DAEMON_E2E_KEEP_STATE=1 ならデバッグ用に残す）。
// 各ステップは独立して try し、1 つが失敗しても残りは必ず実行する。
const cleanupFailures: unknown[] = [];
if (javaTest !== undefined) {
  try {
    await stopChild(javaTest, 'Maven test');
  } catch (error) {
    cleanupFailures.push(error);
  }
}
try {
  await stopChild(daemon, 'daemon');
} catch (error) {
  cleanupFailures.push(error);
}
try {
  await fake.close();
} catch (error) {
  cleanupFailures.push(error);
}
process.off('SIGINT', handleSigint);
process.off('SIGTERM', handleSigterm);
if (process.env.QWEN_DAEMON_E2E_KEEP_STATE === '1') {
  console.error(`Retained Java daemon E2E state at ${temporary}`);
} else {
  try {
    rmSync(temporary, { recursive: true, force: true });
  } catch (error) {
    cleanupFailures.push(error);
  }
}
// 【補足】シグナルで中断された場合は、ハンドラーを外した後に同じシグナルを自分へ送り直す。
// これでプロセスは通常のシグナル終了（例: SIGINT なら終了コード 130）として終わる。
if (receivedSignal !== undefined) {
  process.kill(process.pid, receivedSignal);
}
if (runFailure !== undefined && cleanupFailures.length > 0) {
  throw new AggregateError(
    [runFailure, ...cleanupFailures],
    'Java daemon E2E and cleanup both failed',
  );
}
if (runFailure !== undefined) {
  throw runFailure;
}
if (cleanupFailures.length > 0) {
  throw new AggregateError(cleanupFailures, 'Java daemon E2E cleanup failed');
}
