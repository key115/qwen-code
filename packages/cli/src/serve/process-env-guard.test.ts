/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: serve 層（packages/cli/src/serve）と acp-bridge（packages/acp-bridge/src）の
// 本番コードにおける `process.env` の直接アクセスを、TypeScript コンパイラ API で静的に洗い出し、
// 「理由を書いて許可されたもの」以外を禁止するガード（アーキテクチャテスト）。
// デーモンは複数ワークスペースを同時に扱い、ワークスペースごとの環境変数はオーバーレイ（環境引数）で
// 渡される。そこでプロセス全体の process.env を直接読むと、別ワークスペースの設定を誤って使ったり、
// オーバーレイを素通りしたりする。そのため例外はプロセス単位で正しいものに限り、ファイルごとに
// 理由（reason）とアクセス種別ごとの回数（accesses）を allowedProcessEnvAccesses に登録する。
// 新しいアクセスを追加・変更したら、このテストが失敗するので、ここに理由付きで登録し直す必要がある。
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as ts from 'typescript';
import { describe, expect, it } from 'vitest';

// 【補足】このテストファイル（packages/cli/src/serve/）から 4 階層上がったリポジトリのルート。
// ESM では __dirname が無いため import.meta.url から求める。
const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  '..',
);

// 【補足】走査対象のディレクトリ（serve 層と acp-bridge のソース）。
const scannedRoots = [
  path.join(repoRoot, 'packages', 'cli', 'src', 'serve'),
  path.join(repoRoot, 'packages', 'acp-bridge', 'src'),
];

// 【補足】許可 1 件分: 理由と、アクセス種別ごとの出現回数。種別のキーは次の 3 形式:
// - `key:NAME`: process.env.NAME / process.env['NAME'] のような固定キーの読み書き
// - `computed:式`: process.env[変数や式] のような計算キー（式のソース文字列がそのままキーになる）
// - `whole`: process.env オブジェクト全体を使う（コピーや子プロセスへの受け渡しなど）
interface ProcessEnvAllowance {
  readonly reason: string;
  readonly accesses: Readonly<Record<string, number>>;
}

// 【補足】OS ごとのパス区切りの違い（Windows の `\`）を吸収するため、ファイルパスを正規化した Map にする。
function normalizeAllowances(
  entries: ReadonlyArray<readonly [string, ProcessEnvAllowance]>,
): ReadonlyMap<string, ProcessEnvAllowance> {
  return new Map(
    entries.map(([file, allowance]) => [path.normalize(file), allowance]),
  );
}

// 【補足】許可リスト本体（リポジトリルートからの相対パス → 許可内容）。各エントリの前の【補足】は reason の要約。
const allowedProcessEnvAccesses = normalizeAllowances([
  // 【補足】旧来のメモリパス上書き（プロセス全体の値）は、ランタイムのオーバーレイで消しても本体のメモリ読み取りが使ってしまうため、インポート時に拒否する目的で読む。
  [
    'packages/cli/src/serve/memory-import.ts',
    {
      reason:
        'Import refuses process-global legacy memory path overrides because native memory readers still consume them, even if a runtime overlay clears them.',
      accesses: {
        'computed:key': 1,
      },
    },
  ],
  // 【補足】Hosted のライフサイクル v2 プロファイル・プールのインスタンス ID・work-poll の有効化は、デーモン契約の作成時に固定されるプロセス単位のデプロイ契約。
  [
    'packages/cli/src/serve/hosted-harness-contract.ts',
    {
      reason:
        'The Hosted lifecycle v2 profile advertisement, pool instance identity and work-poll opt-in are process-scoped deployment contracts fixed when the daemon contract is created.',
      accesses: {
        'computed:HOSTED_LIFECYCLE_V2_PROFILES_ENV': 1,
        'computed:HOSTED_HARNESS_WORK_URL_ENV': 1,
        'key:QWEN_HOSTED_HARNESS_INSTANCE_ID': 1,
      },
    },
  ],
  // 【補足】Hosted の work-poll 起動チェックが、work URL・インスタンス ID・常駐セッション上限を起動ごとに 1 回読む。
  [
    'packages/cli/src/serve/hosted-harness-profile.ts',
    {
      reason:
        'The Hosted work-poll startup checks read the process-scoped work URL, pool instance identity, and resident Session limit once per launch.',
      accesses: {
        'computed:HOSTED_HARNESS_WORK_URL_ENV': 1,
        'computed:HOSTED_HARNESS_MAX_SESSIONS_ENV': 1,
        'key:QWEN_HOSTED_HARNESS_INSTANCE_ID': 1,
      },
    },
  ],
  // 【補足】ループ機能の有効化ゲートは Harness 起動時に固定されるプロセス単位の契約（既定オフ）。発火時にユーザーの loop.md を探すため QWEN_HOME も読む。
  [
    'packages/cli/src/serve/hosted-loop-session.ts',
    {
      reason:
        'The loop arming gate is a process-scoped deployment contract fixed when the Harness starts; it gates arming only and defaults off until the acceptance evidence lands. The fire-time resolver also reads QWEN_HOME to locate the user-owned global loop.md, mirroring the interactive resolver’s QWEN_HOME-aware home candidate.',
      accesses: {
        'key:QWEN_MANAGED_AGENT_LOOP_ENABLED': 1,
        'key:QWEN_HOME': 1,
      },
    },
  ],
  // 【補足】E2E 用の障害注入（load 応答を 1 回だけ失わせる）。テスト専用で、登録ごとに 1 回読み 1 回だけ発火する。
  [
    'packages/cli/src/serve/hosted-harness-session/session-open.ts',
    {
      reason:
        'The packaged load-reply-lost fault arm sets QWEN_E2E_DROP_LOAD_REPLY=<sessionId> on the replacement Harness so the bridge loses exactly the first load attach reply for that Session. Test-only, read once per registration and fires once.',
      accesses: {
        'key:QWEN_E2E_DROP_LOAD_REPLY': 1,
      },
    },
  ],
  // 【補足】E2E 用に、アイドル停止までの時間を本番値より短くする設定。本番定数より小さい値のみ受け付ける。
  [
    'packages/cli/src/serve/hosted-harness-session/session-suspension.ts',
    {
      reason:
        'Packaged idle-suspension acceptance sets QWEN_E2E_IDLE_SUSPEND_MS to observe suspension without waiting out the production idle period. Read once per registration and only accepts a value below the production constant.',
      accesses: {
        'key:QWEN_E2E_IDLE_SUSPEND_MS': 1,
      },
    },
  ],
  // 【補足】E2E 用の障害注入（ストリーム完了の永続化後・アシスタント出力のコミット前でクラッシュさせる）。テスト専用。
  [
    'packages/cli/src/serve/hosted-harness-session/turn.ts',
    {
      reason:
        'The packaged finished-before-commit fault arm sets QWEN_E2E_CRASH_BEFORE_ASSISTANT_COMMIT=<sessionId> on the Harness generation that must crash, so the turn holds after its stream Finished marker is durable but before the assistant output commits. Test-only, read once and fires once.',
      accesses: {
        'key:QWEN_E2E_CRASH_BEFORE_ASSISTANT_COMMIT': 1,
      },
    },
  ],
  // 【補足】E2E 用の障害注入（兄弟ツールの承認待ちで保留させる）。本番では設定されない。
  [
    'packages/cli/src/serve/hosted-workspace-tool-turn.ts',
    {
      reason:
        'The packaged A3 mixed-sibling fault arm sets QWEN_E2E_HOLD_PENDING_SIBLING_APPROVAL=<sessionId> on the single replacement generation that must crash, so the turn holds the first sibling approval it asks (the pending sibling after an earlier decided one) once its durable wait is committed. Test-gated, never set in production; read once and fires once.',
      accesses: {
        'key:QWEN_E2E_HOLD_PENDING_SIBLING_APPROVAL': 1,
      },
    },
  ],
  // 【補足】オフライン移行ワーカーが、デプロイ側で決まる QWEN_HOME とファイル履歴ボリュームを固定するために読む。
  [
    'packages/cli/src/serve/workspace-recovery-worker.ts',
    {
      reason:
        'The private offline migration worker pins deployment-owned QWEN_HOME and its retained file-history volume before validating recovery evidence.',
      accesses: { 'key:QWEN_HOME': 2 },
    },
  ],
  // 【補足】git clone の子プロセス用に、リポジトリ位置やホスト設定に関わる変数を除いた環境のコピーを作り、Windows の taskkill パスを OS ルートから求める。
  [
    'packages/cli/src/serve/workspace-git-clone.ts',
    {
      reason:
        'Git clone spawning strips repository-locating and host-configuration variables from a copy of the process environment and resolves the Windows taskkill path from the process-scoped OS root.',
      accesses: { whole: 1, 'key:SystemRoot': 1 },
    },
  ],
  // 【補足】ACP Bridge のデバッグスイッチはプロセス単位。
  [
    'packages/acp-bridge/src/session-control-plane.ts',
    {
      reason: 'The ACP bridge debug switch is process-scoped.',
      accesses: { 'key:QWEN_SERVE_DEBUG': 1 },
    },
  ],
  // 【補足】Windows のプロセスツリー終了で、信頼できる System32 の taskkill パスを OS ルートから求める。
  [
    'packages/acp-bridge/src/process-registry.ts',
    {
      reason:
        'Windows process-tree cleanup resolves the trusted System32 taskkill path from the process-scoped OS root.',
      accesses: { 'key:SystemRoot': 1 },
    },
  ],
  // 【補足】単体でのチャネル起動に、プロセス環境を使う互換フォールバックを残している。
  [
    'packages/acp-bridge/src/spawnChannel.ts',
    {
      reason:
        'Standalone channel spawning keeps a process-environment compatibility fallback.',
      accesses: { whole: 1 },
    },
  ],
  // 【補足】コンテナサンドボックス内で動いているか（SANDBOX）はプロセス単位で、Windows 形式のホストパスをバインドマウント先へ対応付けるのに使う。
  [
    'packages/acp-bridge/src/workspacePaths.ts',
    {
      reason:
        'Whether the daemon runs inside a container sandbox is process-scoped: ' +
        'the sandbox launcher marks the whole process via the SANDBOX env, and ' +
        'workspace canonicalization uses it to map Windows-shaped host paths ' +
        'to their bind-mount location (#7139).',
      accesses: { 'key:SANDBOX': 1 },
    },
  ],
  // 【補足】組み込み利用の呼び出し元が環境引数を省略できるようにするため。
  [
    'packages/cli/src/serve/acp-http-enabled.ts',
    {
      reason:
        'Embedded callers may omit the daemon-level environment argument.',
      accesses: { whole: 1 },
    },
  ],
  // 【補足】組み込みの ACP マウントが環境引数を省略できるようにするため。
  [
    'packages/cli/src/serve/acp-http/index.ts',
    {
      reason:
        'Embedded ACP mounts may omit the daemon-level environment argument.',
      accesses: { whole: 1 },
    },
  ],
  // 【補足】プロセス全体で 1 つのチャネル監督が、子ワーカー用の基本環境を必要とする。
  [
    'packages/cli/src/serve/channel-worker-supervisor.ts',
    {
      reason:
        'The process-global channel supervisor needs a base environment for child workers.',
      accesses: { whole: 1 },
    },
  ],
  // 【補足】デーモンのログ・ランタイムの場所はプロセス単位。
  [
    'packages/cli/src/serve/daemon-logger.ts',
    {
      reason: 'Daemon log and runtime locations are process-scoped.',
      accesses: {
        'key:QWEN_DAEMON_LOG_FILE': 1,
        'key:QWEN_RUNTIME_DIR': 1,
      },
    },
  ],
  // 【補足】組み込み利用の呼び出し元が環境引数を省略できるようにするため。
  [
    'packages/cli/src/serve/daemon-discovery.ts',
    {
      reason:
        'Embedded callers may omit the daemon-level environment argument.',
      accesses: { whole: 1 },
    },
  ],
  // 【補足】serve のデバッグログはプロセス単位。
  [
    'packages/cli/src/serve/debug-mode.ts',
    {
      reason: 'Serve debug logging is process-scoped.',
      accesses: { 'key:QWEN_SERVE_DEBUG': 1 },
    },
  ],
  // 【補足】ワークスペースのオーバーレイを適用する前に、デーモン自身のプロセス環境のスナップショットを取る。
  [
    'packages/cli/src/serve/env-snapshot.ts',
    {
      reason:
        'The daemon snapshots its process environment before applying workspace overlays.',
      accesses: { whole: 1 },
    },
  ],
  // 【補足】高速起動経路の設定が、デーモン起動時の互換状態を初期化する。
  [
    'packages/cli/src/serve/fast-path-settings.ts',
    {
      reason:
        'Fast-path settings initialize daemon bootstrap compatibility state.',
      accesses: {
        'computed:key': 4,
        'key:CLOUD_SHELL': 1,
        'key:GOOGLE_CLOUD_PROJECT': 2,
        'key:QWEN_CODE_TRUSTED_FOLDERS_PATH': 1,
        'key:QWEN_HOME': 3,
        whole: 4,
      },
    },
  ],
  // 【補足】高速起動経路のエントリポイントがプロセスレベルのデーモン既定値を初期化する。
  [
    'packages/cli/src/serve/fast-path.ts',
    {
      reason:
        'The fast-path entry point initializes process-level daemon defaults.',
      accesses: { whole: 2 },
    },
  ],
  // 【補足】ファイルシステム監査ログのパス秘匿（redaction）はデーモン全体のログ方針。
  [
    'packages/cli/src/serve/fs/audit.ts',
    {
      reason: 'Filesystem audit redaction is a daemon-wide logging policy.',
      accesses: { 'key:QWEN_AUDIT_RAW_PATHS': 1 },
    },
  ],
  // 【補足】ローカルで開く機能の可用性はプロセス単位のホストセッション状態（SSH・ディスプレイ・端末）で判定する。Windows の端末起動はデーモン環境を継承し、変数 1 つで対象ディレクトリを渡す。
  [
    'packages/cli/src/serve/local-path-open.ts',
    {
      reason:
        'Local-open availability probes process-scoped host session state ' +
        '(SSH markers, display server, Windows session name, terminal ' +
        'emulators on PATH), so embedded callers may omit the environment ' +
        'argument; the win32 terminal fallback inherits the daemon ' +
        'environment to hand the target directory to PowerShell via one ' +
        'added variable.',
      accesses: { whole: 4 },
    },
  ],
  // 【補足】Managed Runtime の起動時に、デプロイ所有の MCP / Hook マニフェストとプロセス隔離用 cgroup ルートをプロセス環境から選ぶ。拡張機能・Shell の子プロセスには許可リストの変数だけをコピーする。
  [
    'packages/cli/src/serve/managed-context-worker.ts',
    {
      reason:
        'Managed Runtime startup selects its deployment-owned MCP and Hook manifests and the delegated cgroup root for process isolation from the process environment; definitions are then scoped by tenant and workspace. Extension preflight and Shell children copy only the target Runtime environment allowlist through managedExtensionEnvironment, with settings from the selected extension.',
      accesses: {
        whole: 2,
        'key:QWEN_MANAGED_HOOK_CGROUP_ROOT': 1,
        'key:QWEN_MANAGED_HOOK_CONFIG': 1,
        'key:QWEN_MANAGED_MCP_CONFIG': 1,
      },
    },
  ],
  // 【補足】Kubernetes の Downward API が、専用ファイルワーカーに Pod の識別情報を渡す（起動時に固定）。
  [
    'packages/cli/src/serve/managed-csi-file-worker.ts',
    {
      reason:
        'The Kubernetes Downward API supplies Pod identity for the dedicated file worker process; startup freezes that identity for its one immutable Session, independently of workspace environment overlays.',
      accesses: {
        'key:QWEN_NODE_NAME': 1,
        'key:QWEN_POD_NAMESPACE': 1,
        'key:QWEN_POD_UID': 1,
      },
    },
  ],
  // 【補足】Kubernetes の Downward API が、CSI ワーカーに現在の Pod の識別情報を渡す（登録時に取得）。
  [
    'packages/cli/src/serve/managed-csi-worker.ts',
    {
      reason:
        'The Kubernetes Downward API supplies the current Pod identity to the single-Pod CSI worker process; attestation, drain and ACK routes capture it at registration rather than from workspace environment overlays.',
      accesses: {
        'key:QWEN_NODE_NAME': 3,
        'key:QWEN_POD_NAMESPACE': 3,
        'key:QWEN_POD_UID': 3,
      },
    },
  ],
  // 【補足】Hook コマンドが実行ファイル探索・OS 起動にホストの PATH / SystemRoot を、プロセスツリー隔離に cgroup ルートを使う。HOME 等は検証済みのセッションディレクトリから設定する。
  [
    'packages/cli/src/serve/managed-hook-runtime.ts',
    {
      reason:
        'Hook commands use the Runtime host PATH and Windows SystemRoot for executable lookup and OS startup, and the deployment-owned cgroup root for process-tree isolation; HOME and USERPROFILE come from the verified Session directory. Extension Hooks pass the target Runtime environment through managedExtensionEnvironment to copy only its allowlist.',
      accesses: {
        whole: 1,
        'key:PATH': 1,
        'key:QWEN_MANAGED_HOOK_CGROUP_ROOT': 1,
        'key:SystemRoot': 2,
      },
    },
  ],
  // 【補足】フォアグラウンドの Managed ランチャーが、ワークスペースが存在する前にデプロイ側の設定からランタイムと Java を解決する。
  [
    'packages/cli/src/serve/managed-local-runtime.ts',
    {
      reason:
        'The foreground Managed launcher resolves its version-matched runtime and Java from deployment-owned process settings before any Workspace exists.',
      accesses: {
        'key:JAVA_HOME': 1,
        'key:PATH': 1,
        'key:QWEN_MANAGED_LOCAL_RUNTIME_DIR': 1,
      },
    },
  ],
  // 【補足】フォアグラウンドの Managed ランチャーが、自分のデプロイ環境から Java と Hosted Harness プロセスを起動する。
  [
    'packages/cli/src/serve/managed-local-serve.ts',
    {
      reason:
        'The foreground Managed launcher starts its private Java and Hosted Harness processes from its own deployment environment, before any Workspace environment is resolved.',
      accesses: { whole: 2 },
    },
  ],
  // 【補足】MCP の stdio 子プロセスが実行ファイル探索・OS 起動にホストの PATH / SystemRoot を使う。それ以外の環境は検証済みの定義から作る。
  [
    'packages/cli/src/serve/managed-mcp-runtime.ts',
    {
      reason:
        'MCP stdio children use the Runtime host PATH and Windows SystemRoot for executable lookup and OS startup; their remaining environment comes from the verified workspace directory and deployment-owned definition. Extension MCP children pass the target Runtime environment through managedExtensionEnvironment to copy only its allowlist and the selected extension settings.',
      accesses: { 'key:PATH': 1, 'key:SystemRoot': 2, whole: 1 },
    },
  ],
  // 【補足】一度きりの SSH ブートストラップが、資格情報や Node ローダーの上書きを除いた固定の許可リストだけをワーカーへコピーする。
  [
    'packages/cli/src/serve/managed-runtime-bootstrap.ts',
    {
      reason:
        'The one-shot SSH bootstrap copies a fixed allowlist from its host process into a detached worker without forwarding credentials or Node loader overrides.',
      accesses: { 'computed:key': 2 },
    },
  ],
  // 【補足】専用 SSH ワーカーが、起動専用の QWEN_MANAGED 変数と Node ローダーの上書きを、ツール実行前に取り除く。
  [
    'packages/cli/src/serve/managed-runtime-ssh-worker.ts',
    {
      reason:
        'The dedicated SSH worker removes launch-only QWEN_MANAGED variables and Node loader overrides before executing workspace tools.',
      accesses: { 'computed:key': 1, whole: 1 },
    },
  ],
  // 【補足】Runtime ワーカーが自分の起動専用のローダー変数を消して実行コマンドに継承させず、PTY を作る端末ホストに環境を渡す。バックグラウンド観測のゲートも読む。
  [
    'packages/cli/src/serve/managed-runtime-attestation-worker.ts',
    {
      reason:
        'The Runtime worker scrubs the loader variables that only started its own process, so the commands it runs do not inherit them, and passes its environment to the terminal host that spawns PTY sessions. It also reads the QWEN_MANAGED_RUNTIME_OBSERVATION gate that decides whether the worker owns background observation.',
      accesses: { 'key:QWEN_MANAGED_RUNTIME_OBSERVATION': 1, whole: 2 },
    },
  ],
  // 【補足】セッションエージェントがユーザー自身の Claude Code CLI を子プロセスとして動かすので、デーモンの環境を継承する（入れ子のマーカーは除去）。
  [
    'packages/cli/src/serve/session-agents/adapters/claude-cli.ts',
    {
      reason:
        "A session agent runs the user's own Claude Code CLI as a child process, so it inherits the daemon process environment (with nested-Claude markers scrubbed).",
      accesses: { whole: 1 },
    },
  ],
  // 【補足】セッションエージェントがユーザー自身の Codex CLI を子プロセスとして動かすので、デーモンの環境（CODEX_HOME・認証）を継承する。
  [
    'packages/cli/src/serve/session-agents/adapters/codex-app-server.ts',
    {
      reason:
        "A session agent runs the user's own Codex CLI as a child process, so it inherits the daemon process environment (CODEX_HOME, auth).",
      accesses: { whole: 1 },
    },
  ],
  // 【補足】どのエージェント CLI がインストールされているかを、プロセスの PATH と QWEN_AGENT_*_PATH 上書きで調べる。
  [
    'packages/cli/src/serve/session-agents/program-probe.ts',
    {
      reason:
        'Probing which agent CLIs are installed reads the process PATH and the QWEN_AGENT_*_PATH overrides of the daemon process.',
      accesses: { whole: 2 },
    },
  ],
  // 【補足】session_send の MCP 子プロセスがこの CLI を再実行するので、プロセス単位のエントリポイントを読む。
  [
    'packages/cli/src/serve/session-agents/orchestrator.ts',
    {
      reason:
        'The session_send MCP child re-runs this CLI; its entry point is process-scoped, mirroring managed-runtime-session-worker.',
      accesses: { 'key:QWEN_CLI_ENTRY': 1 },
    },
  ],
  // 【補足】ワーカーが Shell のプロセスグループを記録する台帳のパスを起動環境から 1 回読み、自分のコマンドに継承させないよう消す。ps のロケール固定や Windows の taskkill 解決にも使う。
  [
    'packages/cli/src/serve/managed-runtime-ledger.ts',
    {
      reason:
        'The worker keeps its Shell process groups in a ledger the host named in the launch environment — read once and scrubbed so its own commands never inherit the path; its process-table queries read a full environment ' +
        'only to force the ps locale, and its Windows stop path resolves taskkill from the process-scoped OS root.',
      accesses: {
        'computed:MANAGED_RUNTIME_LEDGER_ENV': 2,
        'key:SystemRoot': 1,
        whole: 1,
      },
    },
  ],
  // 【補足】Managed セッションのホストが、自分の CLI エントリとプロセス環境から Runtime ワーカーを起動する。
  [
    'packages/cli/src/serve/managed-runtime-session-worker.ts',
    {
      reason:
        "A Managed session's host starts its Runtime worker from its own CLI entry and process environment, as a Legacy host's commands inherit it.",
      accesses: { 'key:QWEN_CLI_ENTRY': 1, whole: 3 },
    },
  ],
  // 【補足】バックグラウンド Shell の環境に、PATH・HOME・ロケール等の固定許可リストだけをコピーする（秘密情報は名前指定でもコピーしない）。
  [
    'packages/cli/src/serve/managed-runtime-tool-executor.ts',
    {
      reason:
        'The background Shell environment copies a fixed allowlist of inherited shell variables (PATH, HOME, locale, TMPDIR, USER, SHELL) from the Runtime worker process, matching what a Legacy host hands its commands; secrets are never copied by name.',
      accesses: { 'computed:key': 1 },
    },
  ],
  // 【補足】ピッカーの可用性はプロセス単位のホストセッション状態で判定するので、組み込み利用の呼び出し元は環境引数を省略できる。
  [
    'packages/cli/src/serve/native-directory-picker.ts',
    {
      reason:
        'Picker availability probes process-scoped host session state ' +
        '(SSH markers, display server, Windows session name), so embedded ' +
        'callers may omit the environment argument.',
      accesses: { whole: 1 },
    },
  ],
  // 【補足】証明書ローダーのオラクル子プロセスが、チャネルワーカーと同じ OpenSSL 設定になるようデーモン環境を継承する（NODE_OPTIONS は除去）。
  [
    'packages/cli/src/serve/pem-certificate-blocks.ts',
    {
      reason:
        'The certificate-loader oracle child inherits the daemon process environment so it uses the same OpenSSL configuration as channel workers, while stripping NODE_OPTIONS that can alter eval input or corrupt its protocol.',
      accesses: { whole: 1 },
    },
  ],
  // 【補足】serve のエントリポイントはデーモン起動・機能フラグ・子プロセス既定値などを担う。NODE_EXTRA_CA_CERTS は Node 自身が読み込んだ信頼ストアと同じ値を使うため意図的にプロセス環境から 1 回だけ読む。QWEN_CODE_MANAGED_RUNTIME は参照カウント付きで設定・復元するため 4 回のアクセスがある。
  [
    'packages/cli/src/serve/run-qwen-serve.ts',
    {
      reason:
        'The serve entry point owns daemon bootstrap, feature flags, child-process defaults, and the launch-env loader scrub. ' +
        'NODE_EXTRA_CA_CERTS is read from the daemon process environment on purpose: it is the trust store Node itself ' +
        'already loaded for this process, so the worker TLS trust-gap check has to consult the same value to know whether ' +
        "an operator has already supplied the issuing CA. Read once into a local: the check now needs the file's " +
        'contents, not just the path, and a second read could see a different value. The whole-object read copies the ' +
        'daemon environment into the TLS trust probe child. NODE_TLS_REJECT_UNAUTHORIZED is read to skip the ' +
        'worker TLS trust check when it disables verification: workers inherit the variable unscrubbed and dial ' +
        'via fetch, which honors it, so the strict probe would flag an outage that never happens. ' +
        'The Hosted Harness capability digest is a process-scoped deployment contract fixed at daemon bootstrap. ' +
        'One more whole-object read resolves serve.sessionPrWatch: its two environment overrides are boot-time operator ' +
        'contracts, read once beside the settings they override rather than per tick. ' +
        'QWEN_CODE_MANAGED_RUNTIME is the Managed Agent attribution marker: the serve entry reads the ' +
        "launcher's previous value once, stamps '1' for the Hosted Harness profile under a refcount so co-resident " +
        'embedded daemons restore the ambient value only at last close (delete when unset), and releases the same ' +
        'refcount on startup failure — four accesses: read, stamp, restore-delete, restore-write. The inherit-drop ' +
        'for other profiles applies to the per-daemon base env copy, not process.env.',
      accesses: {
        'computed:EXTERNAL_TOOL_GUARD_TOKEN_ENV': 1,
        'computed:HOSTED_HARNESS_CAPABILITY_DIGEST_ENV': 1,
        'computed:QWEN_CODE_MANAGED_RUNTIME_ENV': 4,
        'computed:QWEN_SERVE_CDP_TUNNEL_OVER_WS_ENV': 1,
        'computed:QWEN_SERVE_CLIENT_MCP_OVER_WS_ENV': 1,
        'computed:QWEN_SERVE_PROMPT_DEADLINE_MS_ENV': 1,
        'computed:QWEN_SERVE_WRITER_IDLE_TIMEOUT_MS_ENV': 1,
        'computed:RUNTIME_STARTUP_TIMEOUT_ENV': 1,
        'key:DEV': 1,
        'key:NODE_EXTRA_CA_CERTS': 1,
        'key:NODE_TLS_REJECT_UNAUTHORIZED': 1,
        'key:QWEN_CODE_IDE_WORKSPACE_PATH': 1,
        'key:QWEN_SERVE_NO_MCP_POOL': 1,
        'key:QWEN_SERVE_NO_PERSISTENT_REGISTRATION': 1,
        'key:VITEST_WORKER_ID': 1,
        whole: 7,
      },
    },
  ],
  // 【補足】デーモンのトークンはプロセス単位の QWEN_SERVER_TOKEN を既定にし、リモートバインド時の生成判定で「未設定」と「明示的な空」を区別するためにも読む。
  [
    'packages/cli/src/serve/serve-token.ts',
    {
      reason:
        'Daemon token selection defaults to the process-scoped QWEN_SERVER_TOKEN; ' +
        'the remote-bind resolver reads the same variable so the generation ' +
        'decision distinguishes an absent source from an explicitly empty one.',
      accesses: { 'computed:QWEN_SERVER_TOKEN_ENV': 2 },
    },
  ],
  // 【補足】セッション添付ファイルの保存先ルートは、Bridge 構築時に 1 回読むプロセス単位の設定。
  [
    'packages/cli/src/serve/session-attachments-root.ts',
    {
      reason:
        'The session-attachment storage root is a process-scoped daemon setting read once at bridge construction.',
      accesses: { 'computed:SESSION_ATTACHMENTS_ROOT_ENV': 1 },
    },
  ],
  // 【補足】サンドボックス起動処理が子プロセスの環境を組み立てる（プロバイダーキー・プロキシ・デバッグ設定の転送、SANDBOX_* 制御変数の読み取り）。#9146 の移動で serve/ 配下に入った。
  [
    'packages/cli/src/serve/sandbox.ts',
    {
      reason:
        'The sandbox launcher assembles the sandboxed child environment: ' +
        'it passes through the process environment, forwards provider keys, ' +
        'proxy settings, and debug switches, and reads the SANDBOX_* control ' +
        'variables. Every debugger decision funnels through one ' +
        '`isDebugEnabled()` read of DEBUG. It entered the scanned serve/ ' +
        'layer via the #9146 leaf-layer move.',
      accesses: {
        'computed:envVar': 2,
        'key:BUILD_SANDBOX': 2,
        'key:COLORTERM': 2,
        'key:DEBUG': 1,
        'key:DEBUG_MODE': 1,
        'key:DEBUG_PORT': 2,
        'key:GEMINI_API_KEY': 2,
        'key:GEMINI_MODEL': 2,
        'key:GOOGLE_API_KEY': 2,
        'key:GOOGLE_APPLICATION_CREDENTIALS': 2,
        'key:GOOGLE_CLOUD_LOCATION': 2,
        'key:GOOGLE_CLOUD_PROJECT': 2,
        'key:GOOGLE_GENAI_USE_GCA': 2,
        'key:GOOGLE_GENAI_USE_VERTEXAI': 2,
        'key:HTTP_PROXY': 2,
        'key:HTTPS_PROXY': 2,
        'key:NO_PROXY': 2,
        'key:NODE_ENV': 1,
        'key:NODE_OPTIONS': 1,
        'key:OPENAI_API_KEY': 2,
        'key:OPENAI_BASE_URL': 2,
        'key:OPENAI_MODEL': 2,
        'key:OPENAI_WIRE_API': 2,
        'key:PATH': 2,
        'key:PYTHONPATH': 2,
        'key:QWEN_CODE_INTEGRATION_TEST': 1,
        'key:QWEN_CODE_HOOK_APPROVALS_PATH': 2,
        'key:QWEN_CODE_TRUSTED_FOLDERS_PATH': 2,
        'key:QWEN_CODE_MCP_APPROVALS_PATH': 2,
        'key:QWEN_CODE_WARNINGS_FILE': 2,
        'key:QWEN_CODE_SCRUB_ELECTRON_RUN_AS_NODE': 1,
        'key:QWEN_CODE_TEST_VAR': 2,
        'key:QWEN_MODEL': 2,
        'key:QWEN_SANDBOX_PROXY_COMMAND': 2,
        'key:SANDBOX_ENV': 2,
        'key:SANDBOX_FLAGS': 2,
        'key:SANDBOX_MOUNTS': 2,
        'key:SANDBOX_PORTS': 1,
        'key:SANDBOX_SET_UID_GID': 1,
        'key:SEATBELT_PROFILE': 1,
        'key:TERM': 2,
        'key:VIRTUAL_ENV': 1,
        'key:http_proxy': 2,
        'key:https_proxy': 2,
        'key:no_proxy': 2,
        whole: 6,
      },
    },
  ],
  // 【補足】プロセス全体のアップデーターが、実行中のランチャーと npm インストールの印を記録する。
  [
    'packages/cli/src/serve/routes/daemon-update.ts',
    {
      reason:
        'The process-global updater snapshots the running daemon launcher and its managed npm installation stamp, not workspace configuration.',
      accesses: {
        'key:QWEN_CODE_CLI': 1,
        'key:QWEN_CODE_MANAGED_NPM_PIN': 1,
      },
    },
  ],
  // 【補足】デーモン全体の利用統計オプトアウトは運用者のプロセス単位の決定で、全ワークスペースに適用する必要がある。
  [
    'packages/cli/src/serve/routes/workspace-extensions-controller.ts',
    {
      reason:
        'A daemon-wide ambient usage-statistics opt-out is a process-scoped ' +
        'operator decision that must close the gate for every hosted ' +
        'workspace; an ambient opt-in belongs to another hosted repository.',
      accesses: { 'key:QWEN_USAGE_STATISTICS_ENABLED': 2 },
    },
  ],
  // 【補足】git のエラー秘匿処理が、git が表示する設定パスに名前を付けるため、デーモン自身の HOME / XDG_CONFIG_HOME を使う。
  [
    'packages/cli/src/serve/routes/workspace-git-branches.ts',
    {
      reason:
        "The git error redaction mirrors the daemon process's own HOME/" +
        'XDG_CONFIG_HOME to label the inherited config paths git echoes.',
      accesses: { 'key:HOME': 1, 'key:XDG_CONFIG_HOME': 1 },
    },
  ],
  // 【補足】組み込みサーバー構築の互換フォールバックと、新規ファイルモード方針の既定値にプロセス環境を使う。
  [
    'packages/cli/src/serve/server/fs-factory.ts',
    {
      reason:
        'Embedded server construction keeps a process-environment compatibility fallback, ' +
        'and the new-file-mode policy parser defaults to the daemon process environment.',
      accesses: { 'computed:IDE_WORKSPACE_PATH_ENV_VAR': 1, whole: 1 },
    },
  ],
  // 【補足】組み込みサーバー構築の互換フォールバック。コラボレーション機能のオプトインはセッションが所有しない処理を制御するため起動時に 1 回読む。Hosted のプール設定も 1 回取得する。
  [
    'packages/cli/src/serve/server.ts',
    {
      reason:
        'Embedded server construction keeps a process-environment compatibility fallback. ' +
        'The collaboration opt-in is read once at daemon startup and is process-scoped ' +
        'by design: it governs work no session owns (the dispatch timer and Host ' +
        'transport routes), so it cannot be a per-session setting. ' +
        'The Hosted pool instance and work-poll settings are captured once when the server installs its process-scoped private routes.',
      accesses: {
        'computed:HOSTED_HARNESS_WORK_URL_ENV': 1,
        whole: 1,
        'key:QWEN_CODE_ENABLE_AGENT_COLLABORATION': 1,
        'key:QWEN_HOSTED_HARNESS_INSTANCE_ID': 1,
      },
    },
  ],
  // 【補足】組み込み利用での機能検出の既定値としてデーモンのプロセス環境を使う。
  [
    'packages/cli/src/serve/server/serve-features.ts',
    {
      reason:
        'Embedded feature detection defaults to the daemon process environment.',
      accesses: { whole: 1 },
    },
  ],
  // 【補足】PR 状態の更新間隔はプロセス単位の運用者スイッチ。
  [
    'packages/cli/src/serve/server/session-pr-refresh.ts',
    {
      reason:
        'The PR-state refresh interval (QWEN_SESSION_PR_REFRESH_MINUTES) is a ' +
        'process-scoped operator switch; embedded callers may omit the ' +
        'environment argument.',
      accesses: { whole: 1 },
    },
  ],
  // 【補足】PR 監視はデーモン自身の gh 設定（ログイン情報）を使うので、その設定ディレクトリの優先順位はプロセス単位。
  [
    'packages/cli/src/serve/server/pr-watch-deps.ts',
    {
      reason:
        'The watch reads the daemon’s own gh configuration, whose directory ' +
        'precedence (GH_CONFIG_DIR, XDG_CONFIG_HOME, APPDATA, HOME) is ' +
        'process-scoped: it describes the daemon’s gh login, not any one ' +
        'workspace’s overlay.',
      accesses: { whole: 1 },
    },
  ],
  // 【補足】Live Host の診断はデーモンプロセス全体で有効化する。
  [
    'packages/cli/src/serve/live/live-host-coordinator.ts',
    {
      reason: 'Live Host diagnostics are enabled for the whole daemon process.',
      accesses: { 'key:QWEN_LIVE_DIAGNOSTICS': 1 },
    },
  ],
  // 【補足】Live 音声の診断の有効化と出力先はデーモンプロセス全体の設定。
  [
    'packages/cli/src/serve/live/live-session-coordinator.ts',
    {
      reason:
        'Live audio diagnostics are enabled and located for the whole daemon process.',
      accesses: {
        'key:QWEN_LIVE_DIAGNOSTICS': 2,
        'key:QWEN_LIVE_DIAGNOSTICS_DIR': 1,
      },
    },
  ],
]);

// 【補足】ディレクトリを再帰的にたどり、.ts / .tsx ファイルをすべて列挙する。
function listTypeScriptFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      listTypeScriptFiles(full).forEach((file) => out.push(file));
    } else if (entry.isFile() && /\.tsx?$/.test(full)) {
      out.push(full);
    }
  }
  return out;
}

// 【補足】ソースを TypeScript の AST（抽象構文木）に解析し、`process.env` / `process['env']` の出現を
// 見つけるたびに、その親ノードの形でアクセス種別を判定して数える:
// 1. 親が要素アクセス `process.env[...]` → 引数が文字列リテラルなら key:、それ以外は computed:
// 2. 親がプロパティアクセス `process.env.X` → key:X
// 3. それ以外（代入・引数渡し・スプレッドなど） → whole
// 結果はキーでソートしたオブジェクトとして返す（比較を安定させるため）。
// 正規表現ではなく AST を使うのは、文字列やコメント中の "process.env" を誤検出しないため【推測】。
function findProcessEnvAccesses(
  file: string,
  source: string,
): Readonly<Record<string, number>> {
  const sourceFile = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const accesses = new Map<string, number>();
  const record = (access: string): void => {
    accesses.set(access, (accesses.get(access) ?? 0) + 1);
  };
  const visit = (node: ts.Node): void => {
    const isProcessEnv =
      (ts.isPropertyAccessExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'process' &&
        node.name.text === 'env') ||
      (ts.isElementAccessExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'process' &&
        ts.isStringLiteralLike(node.argumentExpression) &&
        node.argumentExpression.text === 'env');
    if (isProcessEnv) {
      const parent = node.parent;
      if (ts.isElementAccessExpression(parent) && parent.expression === node) {
        const argument = parent.argumentExpression;
        record(
          ts.isStringLiteralLike(argument)
            ? `key:${argument.text}`
            : `computed:${argument.getText(sourceFile)}`,
        );
      } else if (
        ts.isPropertyAccessExpression(parent) &&
        parent.expression === node
      ) {
        record(`key:${parent.name.text}`);
      } else {
        record('whole');
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return Object.fromEntries(
    [...accesses].sort(([left], [right]) => left.localeCompare(right)),
  );
}

describe('serve process.env guard', () => {
  // 【補足】検出器自体のテスト: ドット記法・要素アクセス・混在・全体参照をそれぞれ正しく分類できること。
  it('detects dot and element process.env access expressions', () => {
    expect(
      findProcessEnvAccesses(
        'example.ts',
        `
          process.env.DOT;
          process['env']['ELEMENT'];
          process['env'].MIXED;
          const whole = process['env'];
        `,
      ),
    ).toEqual({
      'key:DOT': 1,
      'key:ELEMENT': 1,
      'key:MIXED': 1,
      whole: 1,
    });
  });

  // 【補足】計算キー（変数やテンプレートリテラル）は computed: ＋式のソース文字列で記録されること。
  it('detects computed process.env access expressions', () => {
    expect(
      findProcessEnvAccesses(
        'example.ts',
        ['process.env[DYNAMIC_VAR];', 'process.env[`TEMPLATE_${key}`];'].join(
          '\n',
        ),
      ),
    ).toEqual({
      'computed:`TEMPLATE_${key}`': 1,
      'computed:DYNAMIC_VAR': 1,
    });
  });

  // 【補足】本命のガード: 走査対象の全本番ファイル（テストファイルは除外）で見つかったアクセスと、
  // 許可リストの宣言を、ファイル単位で完全一致比較する。どちらか一方にしか無いファイルや回数の違いは
  // すべて不一致として列挙され、失敗メッセージに見つかった値・期待値・理由が表示される。
  // 許可リストに残っているのに実際のアクセスが無くなった場合も失敗するので、リストが古くならない。
  it('allows only documented process-scoped process.env expressions', () => {
    const actual = new Map<string, Readonly<Record<string, number>>>();
    for (const root of scannedRoots) {
      for (const file of listTypeScriptFiles(root)) {
        if (/\.(?:test|spec)\.tsx?$/.test(file)) continue;
        const accesses = findProcessEnvAccesses(
          file,
          fs.readFileSync(file, 'utf8'),
        );
        if (Object.keys(accesses).length === 0) continue;
        actual.set(path.normalize(path.relative(repoRoot, file)), accesses);
      }
    }

    const mismatches = [
      ...new Set([...actual.keys(), ...allowedProcessEnvAccesses.keys()]),
    ]
      .sort()
      .flatMap((file) => {
        const found = actual.get(file) ?? {};
        const allowance = allowedProcessEnvAccesses.get(file);
        const expected = allowance?.accesses ?? {};
        const sorted = (accesses: Readonly<Record<string, number>>) =>
          Object.entries(accesses).sort(([left], [right]) =>
            left.localeCompare(right),
          );
        return JSON.stringify(sorted(found)) ===
          JSON.stringify(sorted(expected))
          ? []
          : [
              {
                file,
                found,
                expected,
                reason: allowance?.reason ?? 'No process-scoped exception',
              },
            ];
      });

    expect(
      mismatches,
      'process.env access mismatches — update allowedProcessEnvAccesses with a reason and the new access pattern',
    ).toEqual([]);
  });
});
