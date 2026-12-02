// 【補足】このファイルの役割: qwen serve デーモン（親プロセス）と、そこから子プロセスとして
// 起動されるチャネルワーカー（`qwen channel daemon-worker`）の間で受け渡す環境変数名と定数を集約する。
// 親側は channel-worker-supervisor.ts の createWorkerEnv() でこれらの環境変数を設定し、
// 子側は commands/channel/daemon-worker.ts で読み取る。`qwen channel status/stop/reload/set` や
// `qwen agents join`（commands/agents/join.ts）もデーモン接続先・トークンの既定値としてここを参照する。
// 定数を 1 か所にまとめることで、親子でキー名がずれる事故を防ぐ。
//
// 【補足】CHANNEL_DAEMON_WORKER_SENTINEL: 親がワーカーごとに randomUUID() を入れて渡す環境変数名。
// 値は「このプロセスはデーモン管理下のワーカーである」という目印であると同時に、
// channel-worker-prompt-authorization.ts に登録されるプロンプト認可トークンとしても使われる。
export const CHANNEL_DAEMON_WORKER_SENTINEL = 'QWEN_CHANNEL_DAEMON_WORKER';
// 【補足】ワーカーが親へ IPC でハートビートを送る間隔（ミリ秒）。supervisor 側の
// heartbeatTimeoutMs はこの値より大きくなければならない（channel-worker-supervisor.ts で検証）。
// `15_000` の `_` は数値区切り文字で、Java の `15_000` と同じく可読性のためだけのもの。
export const CHANNEL_WORKER_HEARTBEAT_INTERVAL_MS = 15_000;
// 【補足】ワーカーがデーモン HTTP API を呼ぶときのベアラートークン（bearer token）を渡す環境変数名。
export const QWEN_DAEMON_TOKEN_ENV = 'QWEN_DAEMON_TOKEN';
// 【補足】ワーカーが接続するデーモンのベース URL を渡す環境変数名。
export const QWEN_DAEMON_URL_ENV = 'QWEN_DAEMON_URL';
// 【補足】ワーカーが担当するワークスペース（作業ディレクトリ）のパスを渡す環境変数名。
export const QWEN_DAEMON_WORKSPACE_ENV = 'QWEN_DAEMON_WORKSPACE';
// 【補足】qwen serve 自身のサーバートークンを指定する環境変数名（serve-token.ts で --token の既定値として読む）。
export const QWEN_SERVER_TOKEN_ENV = 'QWEN_SERVER_TOKEN';
// The Hosted Harness's Runtime Broker credential; no worker needs it.
// Hosted Harness の Runtime Broker 用の認証情報。どのワーカーにも不要なもの。
// 【補足】createWorkerEnv() はワーカー用の環境からこの変数を削除し、不要な秘密情報が子プロセスへ
// 漏れないようにしている（最小権限の原則）。
export const MANAGED_RUNTIME_BROKER_TOKEN_ENV =
  'QWEN_MANAGED_RUNTIME_BROKER_TOKEN';
