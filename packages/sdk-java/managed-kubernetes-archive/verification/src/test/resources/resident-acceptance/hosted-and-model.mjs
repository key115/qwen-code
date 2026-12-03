// 【補足】このファイルの役割:
// Resident Workspace（常駐ワークスペース）の受け入れ試験（acceptance）用エントリポイント。
// コンテナ内で起動され、次の 2 つを同時に動かす:
//   1. resident-model.mjs の偽 LLM サーバー（127.0.0.1:4191、決め打ちのツール呼び出しを返す）
//   2. 本物の Qwen Code CLI（/opt/qwen/dist/cli.js）を `serve --profile hosted-harness` で子プロセス起動
// CLI は偽 LLM を OpenAI 互換モデルとして使い、Broker（127.0.0.1:4182）経由でワークスペースのファイルを操作する。
// 有料モデルや外部ネットワークに一切触れずに、常駐ワークスペースでのツール実行を端から端まで確認するのが目的。
// 【推測】Kubernetes 上の受け入れ試験 Pod 内で実行される想定（このリポジトリ内に呼び出し元は見当たらない）。
// 【補足】このディレクトリはビルド/CI 対象外の保管用ソース（managed-kubernetes-archive/README.md 参照）。
import process from 'node:process';
import {
  MODEL_PORT,
  MODEL_BASE_URL,
  createResidentModel,
} from './resident-model.mjs';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';

// 【補足】必須の環境変数を取得する。未設定や NUL 文字を含む値はエラー。
const required = (name) => {
  const value = process.env[name];
  if (!value || value.includes('\0')) throw new Error(`Missing ${name}`);
  return value;
};
// 【補足】秘密情報（トークン）は環境変数に直接入れず、ファイルパスを環境変数で受け取って中身を読む。
// 空・8192 文字超・改行や NUL を含む値は不正として拒否する（ヘッダー注入などを防ぐ）。
const secret = async (name) => {
  const value = await readFile(required(name), 'utf8');
  if (!value || value.length > 8192 || /[\r\n\0]/.test(value))
    throw new Error(`Invalid ${name}`);
  return value;
};
// 【補足】入力値の検証: ケイパビリティのダイジェストは sha256 形式、セッションストアはローカルの固定 URL のみ、
// 実行 ID（run）は英数字と _- の 8〜64 文字。想定外の値なら起動しない。
const capabilityDigest = required('RESIDENT_ACK_CAPABILITY_DIGEST');
if (!/^sha256:[a-f0-9]{64}$/.test(capabilityDigest))
  throw new Error('Invalid capability digest');
const sessionStoreUrl = required('RESIDENT_ACK_SESSION_STORE_URL');
if (sessionStoreUrl !== 'http://127.0.0.1:8081')
  throw new Error('Invalid private Session Store URL');
const run = required('RESIDENT_ACK_RUN_ID');
if (!/^[A-Za-z0-9_-]{8,64}$/.test(run)) throw new Error('Invalid run ID');
const harnessToken = await secret('RESIDENT_ACK_HARNESS_TOKEN_FILE');
const brokerToken = await secret('RESIDENT_ACK_BROKER_TOKEN_FILE');
// 【補足】CLI 用の隔離ディレクトリ（HOME、ランタイム、作業ディレクトリ用のおとり decoy）を作る。
// decoy は CLI の --workspace に渡すダミーの作業場所で、実ファイル操作は Broker 経由のワークスペースで行われる【推測】。
// settings.json では偽 LLM（MODEL_BASE_URL）を唯一のモデルプロバイダーとして登録する。
const home = '/tmp/qwen-ack/home';
const runtime = '/tmp/qwen-ack/runtime';
const decoy = '/tmp/qwen-ack/harness-decoy';
for (const path of [home + '/.qwen', runtime, decoy])
  await mkdir(path, { recursive: true, mode: 0o700 });
await writeFile(
  home + '/.qwen/settings.json',
  JSON.stringify({
    security: { auth: { selectedType: 'openai' } },
    model: { name: 'resident-ack-local' },
    telemetry: { enabled: false },
    modelProviders: {
      openai: [
        {
          id: 'resident-ack-local',
          envKey: 'OPENAI_API_KEY',
          baseUrl: MODEL_BASE_URL,
        },
      ],
    },
  }),
  { mode: 0o600 },
);
// 【補足】証跡（evidence）の保存先。実行 ID ごとのディレクトリで、既に存在すれば mkdir が失敗する（再利用防止）。
const evidenceDirectory = '/tmp/resident-ack-evidence/' + run;
await mkdir('/tmp/resident-ack-evidence', { recursive: true, mode: 0o700 });
await mkdir(evidenceDirectory, { mode: 0o700 });
const model = createResidentModel(run, evidenceDirectory);
await new Promise((resolve, reject) =>
  model.once('error', reject).listen(MODEL_PORT, '127.0.0.1', resolve),
);
// 【補足】本物の CLI を HTTP ブリッジ付きの hosted-harness プロファイルで起動する。
// 環境変数は既存のものを引き継いだうえで、HOME・設定ファイル・一時ディレクトリをすべて隔離パスに差し替え、
// システム設定や信頼済みフォルダ設定も存在しないファイルを指させて、ホスト側の設定の影響を受けないようにする。
const child = spawn(
  process.execPath,
  [
    '/opt/qwen/dist/cli.js',
    'serve',
    '--profile',
    'hosted-harness',
    '--http-bridge',
    '--hostname',
    '127.0.0.1',
    '--port',
    '4170',
    '--require-auth',
    '--no-web',
    '--workspace',
    decoy,
    '--managed-runtime-broker-url',
    'http://127.0.0.1:4182',
    '--managed-runtime-broker-token',
    brokerToken,
  ],
  {
    cwd: decoy,
    stdio: 'inherit',
    env: {
      ...process.env,
      HOME: home,
      QWEN_HOME: home + '/.qwen',
      QWEN_RUNTIME_DIR: runtime,
      OPENAI_API_KEY: 'resident-local-only-no-paid-model',
      OPENAI_BASE_URL: MODEL_BASE_URL,
      QWEN_SERVER_TOKEN: harnessToken,
      QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST: capabilityDigest,
      QWEN_HOSTED_CSI_SESSION_STORE_URL: sessionStoreUrl,
      TMPDIR: '/tmp/qwen-ack',
      TMP: '/tmp/qwen-ack',
      TEMP: '/tmp/qwen-ack',
      QWEN_CODE_SYSTEM_SETTINGS_PATH: '/tmp/qwen-ack/no-system-settings.json',
      QWEN_CODE_SYSTEM_DEFAULTS_PATH: '/tmp/qwen-ack/no-system-defaults.json',
      QWEN_CODE_TRUSTED_FOLDERS_PATH: '/tmp/qwen-ack/no-trusted-folders.json',
    },
  },
);
// 【補足】子プロセスの終了・起動失敗時は偽 LLM も閉じ、終了コードを引き継ぐ。
// SIGTERM / SIGINT を受けたら子プロセスへ転送する（Pod 停止時に CLI も確実に止めるため）。
child.once('error', () => {
  model.close();
  process.exitCode = 1;
});
child.once('exit', (code) => {
  model.close();
  process.exitCode = code ?? 1;
});
for (const signal of ['SIGTERM', 'SIGINT'])
  process.once(signal, () => {
    child.kill(signal);
    model.close();
  });
