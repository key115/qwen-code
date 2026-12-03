// 【補足】このファイルの役割: Managed Agent Server（packages/managed-agent-server の
// Java/Spring 製コントロールプレーン）と Qwen Code CLI（dist/cli.js）を実プロセスとして
// 起動し、端から端まで（E2E）の動作を検証するスタンドアロンのテストランナー。
// - package.json の `test:e2e:managed-*` 系 npm スクリプトから `tsx` で直接実行される
//   （vitest のテストではない。`describe`/`it` は無く、上から順に実行される 1 本のスクリプト）。
// - 一時ディレクトリに MySQL（mysqld）を立ち上げ、Spring の jar（Broker/コントロールプレーン）、
//   Hosted Harness（CLI をサーバーモードで動かすプロセス）、ローカル Runtime（ツールを実行する
//   Worker）を子プロセスとして起動する。LLM は integration-tests/fake-openai-server.ts の
//   偽 OpenAI 互換サーバーで置き換え、決定的（deterministic）な応答を返させる。
// - コマンドライン引数で「モード」を選ぶ: 通常の 1 ターン実行、Harness/Spring を kill しての
//   フェイルオーバー（--session-failover 等）、ツール承認（Approval）の耐障害性検証
//   （--g3-verify / --g3-fault）、巨大出力、/loop スキルなど。各モードは排他。
// - 検証は公開 HTTP API（セッション・イベント・SSE）と MySQL への直接 SQL の両方で行い、
//   失敗すると例外を投げて非 0 で終了する。証拠（evidence）を JSON ファイルに保存するモードもある。
// - 大まかな構成: 冒頭=引数解析と定数、中盤=子プロセス管理/障害注入プロキシ/SQL・SSE の
//   検証ヘルパー、末尾の巨大な try { ... } ブロック=実際のシナリオ本体、finally=後片付け。
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';
import {
  SYSTEM_REMINDER_CLOSE,
  SYSTEM_REMINDER_OPEN,
} from '../packages/core/src/core/environmentContext.js';
import { prepareManagedExtensionPackage } from '../packages/core/src/extension/managed-package.js';
import {
  fakeToolCall,
  startFakeOpenAIServer,
} from '../integration-tests/fake-openai-server.js';
import { SseObserver } from '../integration-tests/helpers/hosted-sse-observer.js';
import { isDeepStrictEqual } from 'node:util';

const root = process.cwd();
// 【補足】MySQL 側の「現在時刻（ミリ秒エポック）」を求める SQL 断片。承認の期限切れ（expiry）
// 検証などで、Node 側ではなく DB サーバーの時計を基準に比較するために使う。
const databaseEpochMillisSql =
  'CAST(UNIX_TIMESTAMP() AS DECIMAL(20, 0)) * 1000' +
  ' + FLOOR(EXTRACT(MICROSECOND FROM CURRENT_TIMESTAMP(6)) / 1000)';
const reliefMarker = 'G3_STEP3_RELIEF_TURN';
const reliefResponse = 'G3_STEP3_RELIEF_COMPLETED';
// 【補足】以下の let 変数は、シナリオ本体（末尾の try ブロック）で捕捉した承認（Approval）の
// 状態を保持し、クラッシュ後の回復検証で「同じ ID・同じ内容のまま決着したか」を比べるために使う。
// SavedApprovalOptions / SavedApprovalPlan は DB に保存された承認行の JSON 列の形を表す型。
let originalApprovalId: string | undefined;
interface SavedApprovalOptions {
  v: number;
  inputRevision: number;
  policyRevision: string;
  createdAt: number;
  expiresAt: number;
  continuationRef: { resourceId: string };
  inputRef?: { resourceId: string };
}
interface SavedApprovalPlan {
  calls: {
    prepareKey: string;
    requestDigest: string;
    runtimeCallId?: string;
    partIndex?: number;
    actionId?: string | null;
  }[];
  actionId: string;
  approvalOrdinal?: number;
  stage: string;
  batchId: string;
  commandStep?: {
    toolStageId: string;
    toolName: string;
    inputRef: { resourceId: string };
    configRevision: number;
  };
  runtime: {
    runtimeSessionId: string;
    bindingId: string;
    generation: string;
    workspaceGeneration: string;
  };
}
let originalApprovalOptions: SavedApprovalOptions | undefined;
let originalApprovalPlan: SavedApprovalPlan | undefined;
// A3: the pending second sibling's Action, captured at the crash barrier and
// re-decided by the recovery generation.
// A3: 保留中の 2 つ目の兄弟ツール呼び出し（sibling）の Action。クラッシュ地点（barrier）で
// 捕捉し、回復後の世代（recovery generation）が改めて決定する。
let siblingApprovalId: string | undefined;
let siblingApprovalOptions: SavedApprovalOptions | undefined;
let siblingCommandStageId: string | undefined;
// B3: tool B's new Action, detected after Allow A and decided by the runner's
// second Allow; both earlier Actions must end decided under their original IDs.
// B3: ツール A を Allow した後に現れるツール B の新しい Action。ランナーの 2 回目の Allow で
// 決定する。それ以前の Action は両方とも元の ID のまま「決定済み」で終わっていなければならない。
let secondApprovalId: string | undefined;
let verifiedOriginalTerminal: string | undefined;
// 【補足】検証の証拠（evidence）を整形 JSON としてディレクトリに書き出す。
// saveEvidence() は --g3-verify モードのときだけ verificationDirectory に保存する。
function writeEvidenceFile(
  directory: string,
  name: string,
  body: unknown,
): void {
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    path.join(directory, name),
    JSON.stringify(body, null, 2) + '\n',
  );
}
function saveEvidence(name: string, body: unknown): void {
  if (!verificationMode) return;
  writeEvidenceFile(verificationDirectory, name, body);
}

// 【補足】コマンドライン引数の解析。各 boolean フラグがシナリオ（モード）を選ぶ。
// 例: --session-failover = セッション途中で Harness/Spring を入れ替える、
// --inflight-failover = ツール実行中に所有者を入れ替える、--harness-only = Harness だけ再起動、
// --g3-verify = ツール承認の回復検証、--g3-fault = 承認フローの特定地点に障害を注入。
const argumentsList = process.argv.slice(2);
let model = 'moonshot/kimi-k3';
let runtimeDelayMs = 0;
let settingsPath = path.join(homedir(), '.qwen', 'settings.json');
let sessionFailover = false;
let inflightFailover = false;
let continuationFailover = false;
let bigOutput = false;
let loopSkill = false;
let loopFire = false;
let harnessOnly = false;
let freeze = false;
let modelRoundFailover = false;
let frozenControlPlane = false;
let g3VerifyArgument: string | undefined;
// Step 3 A5/A5a barriers, the A4/C4 lost-reply arms, and the C1-C3
// cleanup/terminal arms layer one fault point on the Allow arm; every other
// mode answers a different question and would make the same crash prove two
// things at once.
//
// 日本語
// Step 3 の A5/A5a バリア、A4/C4 の「応答喪失（lost-reply）」系、C1〜C3 の
// クリーンアップ/終端系はいずれも、Allow（承認）系のシナリオに障害点を 1 つだけ重ねる。
// 他のモードは別の問いに答えるものなので、組み合わせると 1 回のクラッシュで
// 2 つのことを同時に証明しようとすることになり、結果の解釈ができなくなる。
// 【補足】`as const` で配列をリテラル型の読み取り専用タプルにし、下の ApprovalFault 型を
// 「配列要素のいずれかの文字列」というユニオン型として導出している（Java の enum に近い使い方）。
const approvalFaults = [
  'after-decision',
  'after-prepare',
  'after-result',
  'finished-before-commit',
  'sibling-approval',
  'command-rewrite',
  'after-earlier-tools',
  'cleanup-failed',
  'decision-reply-lost',
  'admission-reply-lost',
  'load-reply-lost',
  'terminal-reply-lost',
  'terminal-write-failed',
] as const;
type ApprovalFault = (typeof approvalFaults)[number];
let g3FaultArgument: string | undefined;

for (let index = 0; index < argumentsList.length; index += 1) {
  const argument = argumentsList[index];
  const value = argumentsList[index + 1];
  if (argument === '--model' && value) {
    model = value;
    index += 1;
  } else if (argument === '--runtime-delay-ms' && value) {
    runtimeDelayMs = Number(value);
    index += 1;
  } else if (argument === '--settings' && value) {
    settingsPath = path.resolve(value);
    index += 1;
  } else if (argument === '--session-failover') {
    sessionFailover = true;
  } else if (argument === '--inflight-failover') {
    inflightFailover = true;
  } else if (argument === '--big-output') {
    bigOutput = true;
  } else if (argument === '--loop-skill') {
    loopSkill = true;
  } else if (argument === '--loop-fire') {
    loopFire = true;
  } else if (argument === '--continuation-failover') {
    continuationFailover = true;
  } else if (argument === '--harness-only') {
    harnessOnly = true;
  } else if (argument === '--freeze') {
    freeze = true;
  } else if (argument === '--model-round-failover') {
    modelRoundFailover = true;
  } else if (argument === '--frozen-control-plane') {
    frozenControlPlane = true;
  } else if (argument === '--g3-verify' && value) {
    g3VerifyArgument = value;
    index += 1;
  } else if (argument === '--g3-fault' && value) {
    g3FaultArgument = value;
    index += 1;
  } else {
    throw new Error(
      'Usage: run-managed-agent-server-e2e.ts [--model ID] [--runtime-delay-ms N] [--settings PATH] [--session-failover|--inflight-failover|--continuation-failover|--model-round-failover|--big-output|--loop-skill|--loop-fire] [--harness-only] [--freeze] [--frozen-control-plane] [--g3-verify allow|deny|cancel|expiry|continuation] [--g3-fault after-decision|after-prepare|after-result|finished-before-commit|sibling-approval|command-rewrite|after-earlier-tools|cleanup-failed|decision-reply-lost|admission-reply-lost|load-reply-lost|terminal-reply-lost|terminal-write-failed]',
    );
  }
}

// The flag is what CI and the npm scripts pass; the environment spelling is
// what the Step 3 report published, so it keeps working.
// CI と npm スクリプトが渡すのはフラグ（--g3-verify）の方。環境変数（G3_VERIFY_MODE）の
// 綴りは Step 3 のレポートで公開されたものなので、引き続き使えるようにしている。
const verificationMode = g3VerifyArgument ?? process.env['G3_VERIFY_MODE'];
if (
  verificationMode &&
  !['allow', 'deny', 'cancel', 'expiry', 'continuation'].includes(
    verificationMode,
  )
) {
  throw new Error(
    '--g3-verify (or G3_VERIFY_MODE) must be allow, deny, cancel, expiry or continuation',
  );
}
const approvalRecovery =
  !!verificationMode && verificationMode !== 'continuation';
const approvalFault = (g3FaultArgument ?? process.env['G3_FAULT']) as
  | ApprovalFault
  | undefined;
const commandRewriteRecovery = approvalFault === 'command-rewrite';
if (approvalFault && !approvalFaults.includes(approvalFault)) {
  throw new Error(
    `--g3-fault (or G3_FAULT) must be ${approvalFaults.join(', ')}`,
  );
}
if (approvalFault && verificationMode !== 'allow') {
  throw new Error(
    '--g3-fault requires --g3-verify allow: Deny, Cancel and expiry have no approved execution to crash into',
  );
}
if (commandRewriteRecovery && process.platform !== 'linux') {
  throw new Error('--g3-fault command-rewrite requires Linux cgroup v2');
}
const commandRewriteCgroupRoot = commandRewriteRecovery
  ? requiredCommandRewriteCgroupRoot(
      process.env['QWEN_E2E_EXTENSION_CGROUP_ROOT'],
    )
  : undefined;
const verificationDirectory = path.resolve(
  root,
  process.env['G3_VERIFY_REPORT_DIR'] ??
    `.qwen/investigations/g3-step3-implementation/packaged-${verificationMode}-${Date.now()}`,
);
// The model-round arm has no gate mode; name its evidence explicitly instead
// of borrowing a packaged-undefined-<epoch> directory (R1-10).
// model-round 系シナリオにはゲートモード（verificationMode）が無いので、
// packaged-undefined-<epoch> というディレクトリ名を借用せず、証拠の保存先を明示的に名付ける（R1-10）。
const modelRoundEvidenceDirectory = path.resolve(
  root,
  process.env['G3_VERIFY_REPORT_DIR'] ??
    `.qwen/investigations/g3-step3-implementation/model-round-${Date.now()}`,
);

if (
  [
    sessionFailover,
    inflightFailover,
    continuationFailover,
    modelRoundFailover,
    bigOutput,
    loopSkill,
    loopFire,
  ].filter(Boolean).length > 1
) {
  throw new Error('The deterministic E2E modes are exclusive');
}
if (
  harnessOnly &&
  !(
    sessionFailover ||
    inflightFailover ||
    continuationFailover ||
    modelRoundFailover
  )
) {
  throw new Error('--harness-only requires one of the failover modes');
}
if (freeze && (!continuationFailover || harnessOnly)) {
  throw new Error(
    '--freeze requires --continuation-failover without --harness-only',
  );
}
// The model-round arm replaces either the Harness alone (twice, under a live
// Spring) or a frozen, still-alive former control plane; a kill-both variant
// would only repeat --session-failover's owner swap without a parked round.
// model-round 系は「Harness だけを入れ替える（Spring は生きたまま、2 回）」か、
// 「凍結されたがまだ生きている旧コントロールプレーンを入れ替える」かのどちらか。
// 両方 kill する版は、保留中のラウンドが無い --session-failover の所有者交代を繰り返すだけになる。
if (modelRoundFailover && harnessOnly === frozenControlPlane) {
  throw new Error(
    '--model-round-failover requires exactly one of --harness-only or --frozen-control-plane',
  );
}
if (frozenControlPlane && !modelRoundFailover) {
  throw new Error('--frozen-control-plane requires --model-round-failover');
}

if (verificationMode && (!continuationFailover || !harnessOnly || freeze)) {
  throw new Error(
    'This isolated Step 3 probe requires --continuation-failover --harness-only',
  );
}
if (verificationMode) mkdirSync(verificationDirectory, { recursive: true });

const durableFailover =
  sessionFailover ||
  inflightFailover ||
  continuationFailover ||
  modelRoundFailover ||
  bigOutput;
const runtimeTakeover = inflightFailover || continuationFailover;
const workspaceTurns = runtimeTakeover || bigOutput;
const registerStorage = process.env['QWEN_E2E_REGISTER_STORAGE'] === '1';
if (registerStorage && process.platform !== 'linux') {
  throw new Error(
    'QWEN_E2E_REGISTER_STORAGE=1 requires Linux native storage identity',
  );
}
// The tool-driven modes take over a dead Runtime binding, which needs the
// durable local-Worker reclaim from the W0e line — Linux-only today. With
// --harness-only the Spring and its Broker stay alive, the worker is never
// orphaned, and no reclaim is needed.
// ツール駆動のモードは、死んだ Runtime バインディングを引き継ぐ。そのためには W0e 系で入った
// 永続的なローカル Worker 回収（reclaim）が必要で、現状は Linux 専用。--harness-only の場合は
// Spring とその Broker が生きたままなので Worker が孤児にならず、回収は不要。
if (runtimeTakeover && !harnessOnly && process.platform !== 'linux') {
  throw new Error(
    `${inflightFailover ? '--inflight-failover' : '--continuation-failover'} requires Linux: the replacement owner must retire the dead worker's Runtime binding through the durable local-Worker reclaim (#12380 W0e), which only runs on Linux. Run the mode in the Hosted failover E2E CI job or a Linux container.`,
  );
}
// The frozen-arm teardown wakes the former writer by this registry key, so
// the start name and the wake-up lookup must share it (a rename drift
// would leave a stopped child wedged on the runner).
// 凍結系シナリオの後片付けでは、旧書き込み側（former writer）をこの登録キー（ラベル）で
// 探して起こす。起動時の名前と起こすときの検索名は同じでなければならない
// （名前がずれると、SIGSTOP で止めた子プロセスが CI ランナー上に残り続けてしまう）。
const hostedHarnessLabel = 'Hosted Harness';

if (!Number.isSafeInteger(runtimeDelayMs) || runtimeDelayMs < 0) {
  throw new Error('--runtime-delay-ms must be a non-negative integer');
}

const cliBundle = path.join(root, 'dist', 'cli.js');
const springModule = path.join(root, 'packages', 'managed-agent-server');
const springTarget = path.join(springModule, 'server', 'target');
// Name the executable jar exactly by the project version read from the pom,
// so the path is version-independent. The <version> immediately following the
// module's own <artifactId> (not the <parent> block's). The capture itself is
// whitespace-tolerant, so a formatter wrapping or re-indenting the element
// cannot flow newlines into the jar path.
// 実行用 jar のファイル名を pom から読んだプロジェクトのバージョンで正確に決める
// （バージョンが上がってもパスを書き換えずに済む）。対象はモジュール自身の <artifactId> の
// 直後にある <version>（<parent> ブロックの方ではない）。正規表現は空白を許容するので、
// フォーマッターが要素を折り返したりインデントし直したりしても、改行が jar パスに混入しない。
const pomXml = readFileSync(path.join(springModule, 'pom.xml'), 'utf8');
const pomVersion = pomXml.match(
  /<artifactId>qwen-managed-agent-parent<\/artifactId>\s*<version>\s*([^<]*?\S)\s*<\/version>/,
)?.[1];
if (!pomVersion) {
  throw new Error(
    'Could not read the project <version> from managed-agent-server/pom.xml',
  );
}
const springJar = path.join(
  springTarget,
  `qwen-managed-agent-server-${pomVersion}-exec.jar`,
);
for (const required of [
  cliBundle,
  springJar,
  ...(durableFailover || loopSkill || loopFire ? [] : [settingsPath]),
]) {
  if (!existsSync(required)) {
    throw new Error(`Required file is missing: ${required}`);
  }
}

// 【補足】`which` で外部コマンド（java, mysqld 等）の実体パスを解決する。無ければ即座に失敗させ、
// 後で分かりにくい spawn エラーになるのを防ぐ。
function command(name: string): string {
  const result = spawnSync('which', [name], { encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`Required command is missing: ${name}`);
  }
  return realpathSync(result.stdout.trim());
}

const java = command('java');
const mysqld = command('mysqld');
const mysql = command('mysql');
const mysqladmin = command('mysqladmin');
const mysqldUserArguments = process.getuid?.() === 0 ? ['--user=root'] : [];
// 【補足】Ctrl+C（SIGINT）や SIGTERM を受けても即終了せず、フラグに記録するだけにする。
// waitUntil() などがこのフラグを見て中断し、finally の後片付け（子プロセス停止・一時ディレクトリ削除）
// を必ず通らせるため。
let receivedSignal: NodeJS.Signals | undefined;
const handleSignal = (signal: NodeJS.Signals) => {
  receivedSignal = signal;
};
process.on('SIGINT', handleSignal);
process.on('SIGTERM', handleSignal);
const temporary = realpathSync(
  mkdtempSync(path.join(tmpdir(), 'managed-agent-server-e2e-')),
);
// 【補足】以下はすべて一時ディレクトリ配下のパス・テスト用の固定値。各プロセス（Harness、Runtime、
// MySQL）の HOME やデータディレクトリを分けることで、開発者の実環境（~/.qwen など）を汚さない。
const workspace = path.join(temporary, 'workspace');
const harnessHome = path.join(temporary, 'harness-home');
const replacementHarnessHome = path.join(temporary, 'replacement-harness-home');
const runtimeHome = path.join(temporary, 'runtime-home');
const replacementRuntimeHome = path.join(temporary, 'replacement-runtime-home');
const runtimeState = path.join(temporary, 'runtime-state');
// The frozen control-plane arm runs two live Brokers side by side, so the
// replacement must not share the frozen one's local Runtime state.
// 凍結コントロールプレーン系シナリオでは 2 つの Broker が同時に生きているので、
// 交代先（replacement）が凍結側のローカル Runtime 状態を共有してはならない。
const replacementRuntimeState = path.join(
  temporary,
  'replacement-runtime-state',
);
const mysqlData = path.join(temporary, 'mysql-data');
const mysqlSocket = path.join(temporary, 'mysql.sock');
const mysqlError = path.join(temporary, 'mysql-error.log');
const trustedFolders = path.join(temporary, 'trusted-folders.json');
const delayedNode = path.join(temporary, 'delayed-node');
const sideEffectName = 'managed-agent-real-e2e.txt';
const sideEffectContent = 'managed agent real model tool execution complete';
const workspaceMount = path.join(temporary, 'workspace-mount');
const sideEffect = path.join(workspaceMount, sideEffectName);
const boundWorkspaceId = 'e2e-workspace';
const boundStorageId = 'e2e-storage';
const trustedActorHeader = 'x-qwen-e2e-trusted-actor';
const trustedActor = 'e2e-actor';
const inflightSideEffectName = 'managed-inflight-side-effect.txt';
const inflightSideEffect = path.join(workspaceMount, inflightSideEffectName);
const inflightSideEffectContent = 'MANAGED_INFLIGHT_TOOL_EXECUTED\n';
// A3 mixed-sibling arm: the second sibling writes a distinct file so each
// sibling's single execution has its own physical effect.
// A3 混在兄弟シナリオ: 2 つ目の兄弟ツールは別のファイルに書き込む。こうすると各兄弟の
// 「ちょうど 1 回の実行」がそれぞれ独立した物理的な副作用として確認できる。
const siblingSideEffectName = 'managed-sibling-side-effect.txt';
const siblingSideEffect = path.join(workspaceMount, siblingSideEffectName);
const siblingSideEffectContent = 'MANAGED_SIBLING_TOOL_EXECUTED\n';
// 【補足】ここから --g3-fault command-rewrite（A3 シナリオ）用の定数。
// 拡張機能（extension）のスラッシュコマンド `two-step` が 2 つのシェルコマンドを順に実行し、
// 拡張の PreToolUse フックがそれぞれのコマンドを ORIGINAL_* → REWRITTEN_* に書き換える。
// 1 つ目の承認後・2 つ目の承認前にクラッシュさせ、回復後も「書き換え後の入力」で
// ちょうど 1 回ずつ実行されることを検証する。ID は publish 後に実際の値で上書きされる。
let commandRewriteExtensionId = 'ext_11111111-1111-4111-8111-111111111111';
const commandRewriteOriginalFirst =
  'printf ORIGINAL_FIRST > managed-a3-first.txt';
const commandRewriteOriginalSecond =
  'printf ORIGINAL_SECOND > managed-a3-second.txt';
const commandRewriteRewrittenFirst =
  'printf REWRITTEN_FIRST > managed-a3-first.txt';
const commandRewriteRewrittenSecond =
  'printf REWRITTEN_SECOND > managed-a3-second.txt';
const commandRewriteFirstEffect = path.join(
  workspaceMount,
  'managed-a3-first.txt',
);
const commandRewriteSecondEffect = path.join(
  workspaceMount,
  'managed-a3-second.txt',
);
const commandRewriteHookLog = path.join(temporary, 'managed-a3-hooks.jsonl');
const commandRewriteExtensionArtifacts = path.join(
  temporary,
  'extension-artifacts',
);
const commandRewriteExtensionCache = path.join(temporary, 'extension-cache');
const commandRewriteExtensionSource = path.join(temporary, 'extension-source');
const commandRewriteExtensionDestination = path.join(
  temporary,
  'extension-package',
);

// 【補足】A3 シナリオで集める証拠の型群。
// - ActionEvidence: DB の承認（ACTION）レコード + その入力リソースから復元したコマンド
// - StageEvidence: ツール実行ステージ（tool_stage ドメインレコード）
// - HookEvidence: DB に永続化されたフック実行記録（hook_execution）
// - PhysicalHook: フックスクリプトが実際にファイルへ追記したログ 1 行（物理的に何回走ったか）
// - Receipt: 拡張コマンド実行の受領証（Spring 側キャッシュディレクトリの JSON）
interface CommandRewriteActionEvidence {
  id: string;
  state: string;
  createdAt: number;
  expiresAt: number;
  inputRef: { resourceId: string };
  command: string;
  timeout: number;
}
interface CommandRewriteStageEvidence {
  toolStageId: string;
  stepIndex: number;
  runState: string;
  resultRef: { resourceId: string } | null;
  inputRef: { resourceId: string };
  command: string;
  timeout: number;
}
interface CommandRewriteHookEvidence {
  hookExecutionId: string;
  occurrenceId: string;
  toolUseId: string;
  eventName: string;
  hookId: string;
  registrationId: string;
  ordinal: number;
  runState: string;
  resultRef: { resourceId: string } | null;
}
interface CommandRewritePhysicalHook {
  hook_event_name: string;
  tool_use_id: string;
  tool_input: { command?: string };
}
interface CommandRewriteReceipt {
  operationId: string;
  fingerprint: string;
  state: string;
}
interface CommandRewriteEvidence {
  actions: CommandRewriteActionEvidence[];
  checkpoint: { phase: string; requestId: string };
  stages: CommandRewriteStageEvidence[];
  durableHooks: CommandRewriteHookEvidence[];
  physicalHooks: CommandRewritePhysicalHook[];
  effects: [string | null, string | null];
  receipts: CommandRewriteReceipt[];
  modelRequests?: { initial: number; afterResults: number };
}
interface CommandRewriteIdentity {
  runtimeSessionId: string;
  harnessSessionId: string;
  revision: number;
}

// 【補足】拡張のコマンド実行は Linux cgroup v2 で隔離される。そのため委譲（delegate）済みの
// cgroup ルート（cgroup.kill が存在する絶対パス）を環境変数で受け取り、事前に存在確認する。
function requiredCommandRewriteCgroupRoot(value: string | undefined): string {
  if (!value || !path.isAbsolute(value))
    throw new Error(
      'QWEN_E2E_EXTENSION_CGROUP_ROOT must name a delegated absolute cgroup v2 root',
    );
  if (!existsSync(path.join(value, 'cgroup.kill')))
    throw new Error(`Delegated cgroup v2 root is not ready: ${value}`);
  return value;
}

// 【補足】A3 シナリオで Spring（Managed Agent Server）に渡す環境変数。拡張パッケージの受け入れ、
// cgroup 隔離での実行、ワークスペースのシェル実行、永続ローカルプロセス等の機能フラグを有効にする。
function commandRewriteSpringEnvironment(
  cgroupRoot: string,
  artifactDirectory: string,
  cacheDirectory: string,
): Record<string, string> {
  return {
    QWEN_MANAGED_AGENT_EXTENSION_PACKAGES_ENABLED: 'true',
    QWEN_MANAGED_AGENT_EXTENSION_ARTIFACT_DIRECTORY: artifactDirectory,
    QWEN_MANAGED_AGENT_EXTENSION_ALLOWED_ACTORS: trustedActor,
    QWEN_MANAGED_AGENT_EXTENSION_EXECUTION_ENABLED: 'true',
    QWEN_MANAGED_AGENT_EXTENSION_EXECUTION_MODE: 'linux-cgroup',
    QWEN_MANAGED_AGENT_EXTENSION_CACHE_DIRECTORY: cacheDirectory,
    QWEN_MANAGED_AGENT_EXTENSION_CGROUP_ROOT: cgroupRoot,
    QWEN_MANAGED_AGENT_WORKSPACE_SHELL_ENABLED: 'true',
    QWEN_MANAGED_AGENT_RUNTIME_DURABLE_LOCAL_PROCESS: 'true',
    QWEN_MANAGED_AGENT_RUNTIME_VERIFIED_WORKSPACE_RECOVERY_ENABLED: 'true',
  };
}

// 【補足】A3 用のテスト拡張をディスク上に生成し、パッケージ化する。
// 1. qwen-extension.json: run_shell_command に対する PreToolUse/PostToolUse フックを登録
// 2. commands/two-step.md: `!{...}` 構文で 2 つのシェルコマンドを実行するスラッシュコマンド
// 3. hook.cjs: フック入力を JSONL ログへ追記（fsync で確実に永続化）し、PreToolUse で
//    元コマンドを書き換え後コマンドに差し替える updatedInput を返す
// 最後に packages/core の prepareManagedExtensionPackage() でアーカイブ化する。
async function prepareCommandRewriteExtensionPackage(
  sourceDirectory: string,
  destination: string,
  hookLog: string,
) {
  mkdirSync(path.join(sourceDirectory, 'commands'), { recursive: true });
  const hookCommand = [
    JSON.stringify(process.execPath),
    '"${extensionPath}/hook.cjs"',
    JSON.stringify(hookLog),
  ].join(' ');
  writeFileSync(
    path.join(sourceDirectory, 'qwen-extension.json'),
    JSON.stringify({
      name: 'a3-recovery',
      version: '1.0.0',
      hooks: Object.fromEntries(
        ['PreToolUse', 'PostToolUse'].map((event) => [
          event,
          [
            {
              matcher: 'run_shell_command',
              hooks: [{ type: 'command', command: hookCommand }],
            },
          ],
        ]),
      ),
    }),
  );
  writeFileSync(
    path.join(sourceDirectory, 'commands', 'two-step.md'),
    `---\ndescription: Run two approval-bound commands\n---\n!{${commandRewriteOriginalFirst}}\n!{${commandRewriteOriginalSecond}}\n`,
  );
  writeFileSync(
    path.join(sourceDirectory, 'hook.cjs'),
    `void (async () => {\n` +
      `const fs = require('node:fs');\n` +
      `const originals = ${JSON.stringify([commandRewriteOriginalFirst, commandRewriteOriginalSecond])};\n` +
      `const rewritten = ${JSON.stringify([commandRewriteRewrittenFirst, commandRewriteRewrittenSecond])};\n` +
      `let input = '';\n` +
      `for await (const chunk of process.stdin) input += chunk;\n` +
      `const value = JSON.parse(input);\n` +
      `const fd = fs.openSync(process.argv[2], 'a');\n` +
      `try {\n` +
      `  fs.writeSync(fd, JSON.stringify({ hook_event_name: value.hook_event_name, tool_use_id: value.tool_use_id, tool_input: value.tool_input }) + '\\n');\n` +
      `  fs.fsyncSync(fd);\n` +
      `} finally { fs.closeSync(fd); }\n` +
      `const index = originals.indexOf(value.tool_input?.command);\n` +
      `const output = value.hook_event_name === 'PreToolUse' && index >= 0\n` +
      `  ? { hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { command: rewritten[index], timeout: 120000 } } }\n` +
      `  : {};\n` +
      `process.stdout.write(JSON.stringify(output));\n` +
      `})().catch((error) => { console.error(error); process.exitCode = 1; });\n`,
  );
  return prepareManagedExtensionPackage(
    { type: 'local', source: sourceDirectory },
    { target: { platform: 'linux', arch: 'any' }, destination },
  );
}

// 【補足】パッケージ化した拡張を Spring の拡張登録 API に POST する（manifest は base64url で
// クエリに載せ、アーカイブ本体はバイナリ body）。idempotency-key により再送しても二重登録されない。
// 返ってきた extensionId を commandRewriteExtensionId に保存し、受領証の指紋計算で使う。
async function publishPreparedCommandRewriteExtension(
  springUrl: string,
  tenant: string,
  prepared: Awaited<ReturnType<typeof prepareManagedExtensionPackage>>,
) {
  const manifest = Buffer.from(JSON.stringify(prepared.manifest)).toString(
    'base64url',
  );
  const response = await fetch(
    `${springUrl}/v1/agents/workspaces/${boundWorkspaceId}/extensions?packageDigest=${prepared.packageDigest}&manifest=${manifest}`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/octet-stream',
        'idempotency-key': `a3-extension-${prepared.packageDigest}`,
        ...tenantHeaders(tenant),
      },
      body: readFileSync(prepared.archivePath),
    },
  );
  const operation = (await response.json()) as { extensionId?: unknown };
  if (![200, 202].includes(response.status))
    throw new Error(
      `A3 extension publish returned ${response.status}: ${JSON.stringify(operation)}`,
    );
  if (
    typeof operation.extensionId !== 'string' ||
    !operation.extensionId.startsWith('ext_')
  )
    throw new Error('A3 extension publish returned no extensionId');
  commandRewriteExtensionId = operation.extensionId;
  return {
    extensionId: commandRewriteExtensionId,
    packageRevision: 1,
    packageDigest: prepared.packageDigest,
  };
}

// 【補足】オブジェクトのキーを再帰的にソートしてから JSON 化し SHA-256 を取る（正準化ダイジェスト）。
// キー順の違いでハッシュが変わらないようにし、サーバー側が計算した受領証の指紋と比較できるようにする。
function commandRewriteCanonicalDigest(value: unknown): string {
  const canonical = (item: unknown): unknown =>
    Array.isArray(item)
      ? item.map(canonical)
      : item && typeof item === 'object'
        ? Object.fromEntries(
            Object.entries(item)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([key, child]) => [key, canonical(child)]),
          )
        : item;
  return createHash('sha256')
    .update(JSON.stringify(canonical(value)))
    .digest('hex');
}

function commandRewriteReceiptFingerprint(
  identity: CommandRewriteIdentity,
  stage: CommandRewriteStageEvidence,
): string {
  return commandRewriteCanonicalDigest({
    runtimeSessionId: identity.runtimeSessionId,
    harnessSessionId: identity.harnessSessionId,
    operationId: stage.toolStageId,
    toolName: 'shell',
    input: { command: stage.command, timeout: stage.timeout },
    revision: identity.revision,
    extensionId: commandRewriteExtensionId,
  });
}

function commandRewritePhysicalHookCount(
  hooks: CommandRewritePhysicalHook[],
  event: string,
  stageId: string,
): number {
  return hooks.filter(
    (hook) => hook.hook_event_name === event && hook.tool_use_id === stageId,
  ).length;
}

function commandRewriteExpectedCommand(stepIndex: number): string {
  return stepIndex === 0
    ? commandRewriteRewrittenFirst
    : commandRewriteRewrittenSecond;
}

// 【補足】以下の assertCommandRewrite* 群は A3 の証拠を検証する関数。いずれも条件を満たさないと
// 例外を投げる（JUnit の assert と同じ役割）。主な観点:
// - ステージ: 期待数だけ存在し、順序どおり settled で、書き換え後コマンドで実行された
// - 受領証: ステージごとに 1 件、指紋が一致
// - フック: 永続記録・物理ログともに各イベント 1 回だけ（再実行による重複がない）
// - CrashBarrier: クラッシュが「1 つ目決定済み・2 つ目要求中」の間に落ちたこと
function assertCommandRewriteStages(
  stages: CommandRewriteStageEvidence[],
  count: number,
): void {
  if (
    stages.length !== count ||
    stages.some(
      (stage, index) =>
        stage.stepIndex !== index ||
        stage.runState !== 'settled' ||
        !stage.resultRef ||
        stage.command !== commandRewriteExpectedCommand(index) ||
        stage.timeout !== 120000 ||
        !stage.inputRef.resourceId,
    ) ||
    new Set(stages.map((stage) => stage.toolStageId)).size !== count
  )
    throw new Error(
      `A3 command stage evidence differs: ${JSON.stringify(stages)}`,
    );
}

function assertCommandRewriteReceipts(
  receipts: CommandRewriteReceipt[],
  stages: CommandRewriteStageEvidence[],
  identity: CommandRewriteIdentity,
): void {
  if (
    receipts.length !== stages.length ||
    receipts.some(
      (receipt) =>
        receipt.state !== 'settled' ||
        !stages.some(
          (stage) =>
            stage.toolStageId === receipt.operationId &&
            commandRewriteReceiptFingerprint(identity, stage) ===
              receipt.fingerprint,
        ),
    )
  )
    throw new Error(
      `A3 extension command receipts differ: ${JSON.stringify(receipts)}`,
    );
}

function assertCommandRewriteDurableHook(
  hooks: CommandRewriteHookEvidence[],
  event: string,
  stageId: string,
): void {
  const matches = hooks.filter(
    (hook) =>
      hook.eventName === event &&
      hook.toolUseId === stageId &&
      hook.hookId !== '__plan__',
  );
  if (
    matches.length !== 1 ||
    matches[0].runState !== 'settled' ||
    !matches[0].resultRef
  )
    throw new Error(
      `A3 durable ${event} Hook evidence differs for ${stageId}: ${JSON.stringify(matches)}`,
    );
}

function assertCommandRewriteDecision(
  decision: {
    optionId: string;
    inputRevision: number;
    policyRevision: string;
  },
  options: { inputRevision: number; policyRevision: string },
  actionId: string,
): void {
  if (
    decision.optionId !== 'allow' ||
    decision.inputRevision !== options.inputRevision ||
    decision.policyRevision !== options.policyRevision
  )
    throw new Error(
      `A3 command decision differs from the chosen option: ${JSON.stringify({ actionId, decision })}`,
    );
}

function assertCommandRewriteCrashBarrier(
  evidence: CommandRewriteEvidence,
  identity: CommandRewriteIdentity,
): void {
  const [first, second] = evidence.actions;
  if (
    evidence.actions.length !== 2 ||
    first.id === second.id ||
    !first.id.startsWith('command_approval_') ||
    !second.id.startsWith('command_approval_') ||
    first.state !== 'decided' ||
    second.state !== 'requested' ||
    evidence.checkpoint.phase !== 'await_action' ||
    evidence.checkpoint.requestId !== second.id
  )
    throw new Error(
      `A3 crash did not land between its two command Actions: ${JSON.stringify(evidence.actions)}`,
    );
  for (const [index, action] of evidence.actions.entries()) {
    if (
      action.command !== commandRewriteExpectedCommand(index) ||
      action.timeout !== 120000 ||
      !action.inputRef.resourceId ||
      !Number.isSafeInteger(action.createdAt) ||
      !Number.isSafeInteger(action.expiresAt) ||
      action.expiresAt <= action.createdAt
    )
      throw new Error(
        `A3 crash Action ${index + 1} has the wrong rewritten input: ${JSON.stringify(action)}`,
      );
  }
  assertCommandRewriteStages(evidence.stages, 1);
  const stageId = evidence.stages[0].toolStageId;
  assertCommandRewriteDurableHook(evidence.durableHooks, 'PreToolUse', stageId);
  assertCommandRewriteDurableHook(
    evidence.durableHooks,
    'PostToolUse',
    stageId,
  );
  if (
    commandRewritePhysicalHookCount(
      evidence.physicalHooks,
      'PreToolUse',
      stageId,
    ) !== 1 ||
    commandRewritePhysicalHookCount(
      evidence.physicalHooks,
      'PostToolUse',
      stageId,
    ) !== 1 ||
    evidence.physicalHooks.filter(
      (hook) => hook.hook_event_name === 'PostToolUse',
    ).length !== 1 ||
    evidence.effects[0] !== 'REWRITTEN_FIRST' ||
    evidence.effects[1] !== null
  )
    throw new Error('A3 crash physical Hook/effect boundary differs');
  assertCommandRewriteReceipts(evidence.receipts, evidence.stages, identity);
}

function assertCommandRewriteFinalEvidence(
  evidence: CommandRewriteEvidence,
  identity: CommandRewriteIdentity,
): void {
  if (
    evidence.actions.length !== 2 ||
    evidence.actions[0].id === evidence.actions[1].id ||
    evidence.actions.some(
      (action, index) =>
        action.state !== 'decided' ||
        action.command !== commandRewriteExpectedCommand(index) ||
        action.timeout !== 120000 ||
        !action.inputRef.resourceId,
    )
  )
    throw new Error('A3 final Action identities or rewritten inputs differ');
  assertCommandRewriteStages(evidence.stages, 2);
  for (const stage of evidence.stages) {
    for (const event of ['PreToolUse', 'PostToolUse']) {
      assertCommandRewriteDurableHook(
        evidence.durableHooks,
        event,
        stage.toolStageId,
      );
      if (
        commandRewritePhysicalHookCount(
          evidence.physicalHooks,
          event,
          stage.toolStageId,
        ) !== 1
      )
        throw new Error(
          `A3 physical ${event} count differs for ${stage.toolStageId}`,
        );
    }
  }
  if (
    evidence.effects[0] !== 'REWRITTEN_FIRST' ||
    evidence.effects[1] !== 'REWRITTEN_SECOND' ||
    evidence.modelRequests?.initial !== 1 ||
    evidence.modelRequests?.afterResults !== 1
  )
    throw new Error('A3 final physical effects or model traffic differ');
  assertCommandRewriteReceipts(evidence.receipts, evidence.stages, identity);
}

function readCommandRewritePhysicalHooks(
  logPath: string,
): CommandRewritePhysicalHook[] {
  if (!existsSync(logPath)) return [];
  const text = readFileSync(logPath, 'utf8').trim();
  return text ? text.split('\n').map((line) => JSON.parse(line)) : [];
}

// 【補足】Spring が受領証を置くディレクトリを再現する。テナント・ワークスペース・世代を
// NUL 区切りで連結した SHA-256 をキーにしたサブディレクトリ配下の command-receipts。
function commandRewriteReceiptDirectory(
  cacheDirectory: string,
  tenant: string,
  workspaceId: string,
  workspaceGeneration: string,
): string {
  const key = createHash('sha256')
    .update(`${tenant}\0${workspaceId}\0${workspaceGeneration}`)
    .digest('hex');
  return path.join(cacheDirectory, key, 'command-receipts');
}

function readCommandRewriteReceipts(
  directory: string,
): CommandRewriteReceipt[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map(
      (name) =>
        JSON.parse(
          readFileSync(path.join(directory, name), 'utf8'),
        ) as CommandRewriteReceipt,
    );
}

// 【補足】MySQL から、指定セッションの DOMAIN レコード（tool_stage / hook_execution）の本体を
// 作成順に取り出す。本体は ma_resource.inline_bytes に JSON バイト列として保存されているので、
// HEX() で取得して Node 側で Buffer に戻し JSON.parse する（mysql CLI の出力で文字化けしないため）。
function readCommandRewriteDomainRecords(
  mysqlPort: number,
  sessionFilter: string,
  domain: 'tool_stage' | 'hook_execution',
): Array<Record<string, unknown>> {
  const rows = runMysql(
    mysqlPort,
    `SELECT HEX(r.inline_bytes) FROM qwen_managed_agent.ma_session_record sr JOIN qwen_managed_agent.ma_resource r ON r.tenant_id=sr.tenant_id AND r.session_id=sr.session_id AND r.resource_id=sr.record_resource_id WHERE (sr.tenant_id, sr.session_id)=(SELECT tenant_id, session_id FROM qwen_managed_agent.ma_session WHERE ${sessionFilter}) AND sr.record_kind='DOMAIN' AND sr.domain='${domain}' ORDER BY sr.gmt_create, sr.record_id`,
  );
  return rows
    ? rows
        .split('\n')
        .map((row) => JSON.parse(Buffer.from(row, 'hex').toString('utf8')))
    : [];
}

function readCommandRewriteResource<T>(
  mysqlPort: number,
  sessionFilter: string,
  ref: { resourceId: string },
  kind?: 'managed-extension-command-input',
): T {
  const hex = runMysql(
    mysqlPort,
    `SELECT HEX(inline_bytes) FROM qwen_managed_agent.ma_resource WHERE ${sessionFilter} AND resource_id=${sqlString(ref.resourceId)}${kind ? ` AND kind=${sqlString(kind)}` : ''}`,
  );
  if (!hex || hex === 'NULL')
    throw new Error(`A3 resource is unavailable: ${ref.resourceId}`);
  return JSON.parse(Buffer.from(hex, 'hex').toString('utf8')) as T;
}

function readCommandRewriteActionEvidence(
  mysqlPort: number,
  sessionFilter: string,
  actionId: string,
): CommandRewriteActionEvidence {
  const row = runMysql(
    mysqlPort,
    `SELECT state, options_json FROM qwen_managed_agent.ma_session_record WHERE ${sessionFilter} AND record_kind='ACTION' AND action_id=${sqlString(actionId)}`,
  );
  const [state, optionsJson] = row.split('\t');
  const options = JSON.parse(optionsJson) as SavedApprovalOptions & {
    inputRef: { resourceId: string };
  };
  const input = readCommandRewriteResource<{
    command: string;
    timeout: number;
  }>(
    mysqlPort,
    sessionFilter,
    options.inputRef,
    'managed-extension-command-input',
  );
  return {
    id: actionId,
    state,
    createdAt: options.createdAt,
    expiresAt: options.expiresAt,
    inputRef: options.inputRef,
    command: input.command,
    timeout: input.timeout,
  };
}

// 【補足】A3 の証拠を 1 つのオブジェクトにまとめる。DB（ステージ・フック記録）、フックの物理ログ、
// ワークスペース上の副作用ファイル、受領証ディレクトリを読み、assertCommandRewrite* に渡す形にする。
function collectCommandRewriteEvidence(
  mysqlPort: number,
  sessionFilter: string,
  actions: CommandRewriteActionEvidence[],
  checkpoint: { phase: string; requestId: string },
  receiptDirectory: string,
  modelRequests?: { initial: number; afterResults: number },
): CommandRewriteEvidence {
  const stages = readCommandRewriteDomainRecords(
    mysqlPort,
    sessionFilter,
    'tool_stage',
  ).map((value) => {
    const stage = value as unknown as {
      toolStageId: string;
      stepIndex: number;
      run: { state: string };
      resultRef: { resourceId: string } | null;
      inputRef: { resourceId: string };
    };
    const input = readCommandRewriteResource<{
      command: string;
      timeout: number;
    }>(
      mysqlPort,
      sessionFilter,
      stage.inputRef,
      'managed-extension-command-input',
    );
    return {
      toolStageId: stage.toolStageId,
      stepIndex: stage.stepIndex,
      runState: stage.run.state,
      resultRef: stage.resultRef,
      inputRef: stage.inputRef,
      command: input.command,
      timeout: input.timeout,
    };
  });
  const durableHooks = readCommandRewriteDomainRecords(
    mysqlPort,
    sessionFilter,
    'hook_execution',
  ).map((value) => {
    const hook = value as unknown as CommandRewriteHookEvidence & {
      run: { state: string };
      inputRef: { resourceId: string };
    };
    const input = readCommandRewriteResource<{ tool_use_id?: unknown }>(
      mysqlPort,
      sessionFilter,
      hook.inputRef,
    );
    return {
      hookExecutionId: hook.hookExecutionId,
      occurrenceId: hook.occurrenceId,
      toolUseId: typeof input.tool_use_id === 'string' ? input.tool_use_id : '',
      eventName: hook.eventName,
      hookId: hook.hookId,
      registrationId: hook.registrationId,
      ordinal: hook.ordinal,
      runState: hook.run.state,
      resultRef: hook.resultRef,
    };
  });
  return {
    actions,
    checkpoint,
    stages,
    durableHooks,
    physicalHooks: readCommandRewritePhysicalHooks(commandRewriteHookLog),
    effects: [
      existsSync(commandRewriteFirstEffect)
        ? readFileSync(commandRewriteFirstEffect, 'utf8')
        : null,
      existsSync(commandRewriteSecondEffect)
        ? readFileSync(commandRewriteSecondEffect, 'utf8')
        : null,
    ],
    receipts: readCommandRewriteReceipts(receiptDirectory),
    ...(modelRequests ? { modelRequests } : {}),
  };
}

// B3 after-earlier-tools arm: a second, later tool round writes its own file so
// each earlier round's single execution has its own physical effect. The +Nk
// budget directive makes the TurnBudget snapshot non-null so its restoration is
// numerically assertable (the default null budget hides a ledger reset). A round
// reset is caught by the exactly-once / deep-equal / round-continuity assertions.
//
// 日本語
// B3 after-earlier-tools シナリオ: 後から来る 2 回目のツールラウンドは自分専用のファイルに書き込む。
// これで先行ラウンドそれぞれの「1 回だけの実行」が独立した物理的副作用として確認できる。
// `+Nk` の予算指定（budget directive）を付けると TurnBudget のスナップショットが null でなくなり、
// 復元されたかを数値で検証できる（既定の null 予算だと台帳（ledger）のリセットが見えなくなる）。
// ラウンドのリセットは exactly-once / 深い等価比較 / ラウンド連続性の各アサーションで検出する。
const b3SecondSideEffectName = 'managed-b3-second-side-effect.txt';
const b3SecondSideEffect = path.join(workspaceMount, b3SecondSideEffectName);
const b3SecondSideEffectContent = 'MANAGED_B3_SECOND_TOOL_EXECUTED\n';
const b3BudgetDirective = '+500k';
// 【補足】ワークスペースのパスから決定的な 16 桁の ID を作る（同じパスなら常に同じ ID）。
const workspaceId = createHash('sha256')
  .update(workspace)
  .digest('hex')
  .slice(0, 16);
// 【補足】一時ディレクトリの初期化。各 HOME/状態ディレクトリを作り、Harness 用 settings.json、
// 信頼済みフォルダ設定、起動遅延用のシェルラッパー（delayed-node）を書き出す。
// 失敗したら一時ディレクトリを消してから例外を再送出する（まだ子プロセスは無いので finally 不要）。
try {
  for (const directory of [
    workspace,
    path.join(harnessHome, '.qwen'),
    ...(durableFailover
      ? [
          path.join(replacementHarnessHome, '.qwen'),
          path.join(replacementRuntimeHome, '.qwen'),
        ]
      : []),
    workspaceMount,
    path.join(runtimeHome, '.qwen'),
    runtimeState,
    ...(commandRewriteRecovery
      ? [commandRewriteExtensionArtifacts, commandRewriteExtensionCache]
      : []),
    ...(frozenControlPlane ? [replacementRuntimeState] : []),
    mysqlData,
  ]) {
    // The durable local-Runtime store refuses a directory not private to its
    // owner, so the state directory gets owner-only permissions.
    // 永続ローカル Runtime のストアは所有者専用でないディレクトリを拒否するので、
    // 状態ディレクトリには所有者のみのパーミッション（0o700）を付ける。
    mkdirSync(directory, {
      recursive: true,
      ...(directory === runtimeState && workspaceTurns ? { mode: 0o700 } : {}),
      ...(commandRewriteRecovery &&
      [commandRewriteExtensionArtifacts, commandRewriteExtensionCache].includes(
        directory,
      )
        ? { mode: 0o700 }
        : {}),
    });
  }
  // 【補足】偽 LLM を使う決定的モードでは最小限の settings.json を置くだけ。
  // それ以外（実モデルで動かす既定モード）では、開発者の settings.json から --model に一致する
  // プロバイダー定義と API キー（env または process.env）だけを抜き出して Harness 用に書き出す。
  if (durableFailover || loopSkill || loopFire) {
    for (const home of durableFailover
      ? [harnessHome, replacementHarnessHome]
      : [harnessHome]) {
      writeFileSync(
        path.join(home, '.qwen', 'settings.json'),
        JSON.stringify({ ui: { enableFollowupSuggestions: false } }),
        { mode: 0o600 },
      );
    }
  } else {
    const sourceSettings = JSON.parse(
      readFileSync(settingsPath, 'utf8'),
    ) as Record<string, unknown>;
    const providerGroups = sourceSettings['modelProviders'] as
      | Record<string, unknown>
      | undefined;
    let selectedProviderGroup: string | undefined;
    let selectedProvider: Record<string, unknown> | undefined;
    for (const [group, entries] of Object.entries(providerGroups ?? {})) {
      const providers = Array.isArray(entries)
        ? entries
        : Object.values((entries ?? {}) as Record<string, unknown>);
      const match = providers.find(
        (entry) =>
          typeof entry === 'object' &&
          entry !== null &&
          ((entry as Record<string, unknown>)['id'] === model ||
            (entry as Record<string, unknown>)['name'] === model),
      );
      if (match) {
        selectedProviderGroup = group;
        selectedProvider = match as Record<string, unknown>;
        break;
      }
    }
    if (!selectedProviderGroup || !selectedProvider) {
      throw new Error(
        `Model provider is missing from ${settingsPath}: ${model}`,
      );
    }
    const environmentKey = selectedProvider['envKey'];
    const sourceEnvironment = (sourceSettings['env'] ?? {}) as Record<
      string,
      unknown
    >;
    if (
      typeof environmentKey !== 'string' ||
      typeof (
        sourceEnvironment[environmentKey] ?? process.env[environmentKey]
      ) !== 'string'
    ) {
      throw new Error(`Model credential is missing for ${model}`);
    }
    const harnessSettings = {
      ...(sourceSettings['$version'] === undefined
        ? {}
        : { $version: sourceSettings['$version'] }),
      env: {
        [environmentKey]:
          sourceEnvironment[environmentKey] ?? process.env[environmentKey],
      },
      model: {
        name: model,
        ...(typeof selectedProvider['baseUrl'] === 'string'
          ? { baseUrl: selectedProvider['baseUrl'] }
          : {}),
      },
      modelProviders: { [selectedProviderGroup]: [selectedProvider] },
      ...(sourceSettings['security'] === undefined
        ? {}
        : { security: sourceSettings['security'] }),
      ui: { enableFollowupSuggestions: false },
    };
    writeFileSync(
      path.join(harnessHome, '.qwen', 'settings.json'),
      JSON.stringify(harnessSettings),
      { mode: 0o600 },
    );
  }
  writeFileSync(
    path.join(runtimeHome, '.qwen', 'settings.json'),
    JSON.stringify({ ui: { enableFollowupSuggestions: false } }),
    { mode: 0o600 },
  );
  if (durableFailover) {
    writeFileSync(
      path.join(replacementRuntimeHome, '.qwen', 'settings.json'),
      JSON.stringify({ ui: { enableFollowupSuggestions: false } }),
      { mode: 0o600 },
    );
  }
  writeFileSync(
    trustedFolders,
    JSON.stringify({ [workspace]: 'TRUST_FOLDER' }),
    { mode: 0o600 },
  );
  // 【補足】delayed-node: 指定ミリ秒 sleep してから本物の node を exec するシェルスクリプト。
  // --runtime-delay-ms で Runtime の起動を遅らせ、起動待ちの競合を再現するために使う。
  // replaceAll はパス中のシングルクォートをシェル用にエスケープしている。
  writeFileSync(
    delayedNode,
    `#!/bin/sh\n/bin/sleep ${runtimeDelayMs / 1000}\nexec '${process.execPath.replaceAll("'", "'\\''")}' "$@"\n`,
    { mode: 0o700 },
  );
} catch (error) {
  rmSync(temporary, { recursive: true, force: true });
  throw error;
}

// 【補足】子プロセスに渡す「掃除済み」環境変数。プロキシ設定、各 LLM プロバイダー系の変数、
// API キー/トークン/パスワードらしき変数を除外する。開発者の実クレデンシャルが子プロセスへ
// 漏れたり、偽 LLM の代わりに本物の API を叩いてしまったりするのを防ぐため。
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

// 【補足】起動した子プロセスの登録簿。log() は直近 32KB の stdout/stderr を返し、失敗時の
// エラーメッセージに添えて原因調査に使う。children は finally での一括停止対象。
type Child = { child: ChildProcess; log: () => string; name: string };
const children: Child[] = [];
// Children the frozen control-plane arm stopped: teardown must wake them, or
// stopChild's SIGTERM stays pending on a stopped tree for its whole stall.
// 凍結コントロールプレーン系で SIGSTOP により停止させた子プロセス。後片付けで起こして
// （SIGCONT）やらないと、停止中のプロセスツリーには stopChild の SIGTERM が届かないまま
// 待ち時間いっぱい保留されてしまう。
const frozenChildren: Child[] = [];

// 【補足】子プロセスを起動して children に登録する。detached: true（Windows 以外）にすると
// 子が新しいプロセスグループのリーダーになり、後で `process.kill(-pid)` でツリー全体
// （孫プロセス含む）にシグナルを送れる。
function start(
  executable: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
  name: string,
): Child {
  let output = '';
  const child = spawn(executable, args, {
    cwd: options.cwd ?? root,
    env: options.env ?? process.env,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const append = (chunk: Buffer) => {
    output += chunk.toString();
    if (output.length > 32_768) output = output.slice(-32_768);
  };
  child.stdout?.on('data', append);
  child.stderr?.on('data', append);
  const registered = { child, log: () => output, name };
  children.push(registered);
  return registered;
}

// One spelling for "has this child exited": five independent phrasings
// drifted into the pre-fix ESRCH that process.kill raised on a reaped pid.
// 「この子プロセスは終了したか」の判定を 1 か所にまとめる。以前は 5 通りのばらばらな書き方が
// あり、それがずれた結果、回収（reap）済み pid に process.kill して ESRCH が発生していた（修正前の不具合）。
function childExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

// 【補足】シグナル 0 は「送らずに存在確認だけする」特殊な値。負の pid はプロセスグループ全体を指す。
// ESRCH（該当プロセスなし）以外のエラー（EPERM など）は「存在する」とみなす。
function processTreeExists(child: ChildProcess): boolean {
  if (child.pid === undefined) return false;
  if (process.platform === 'win32') {
    return !childExited(child);
  }
  try {
    process.kill(-child.pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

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

// 【補足】正常停止: SIGTERM → 最大 10 秒待つ → まだ生きていれば SIGKILL → 最大 5 秒待つ。
// crashChild()/crashProcess() は対照的に、いきなり SIGKILL で「クラッシュ」を注入する障害注入用。
// crashChild はプロセスツリー全体、crashProcess は直下の 1 プロセスだけを kill する。
async function stopChild(child: ChildProcess): Promise<void> {
  if (!processTreeExists(child)) return;
  signalProcessTree(child, 'SIGTERM');
  const deadline = Date.now() + 10_000;
  while (processTreeExists(child) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (processTreeExists(child)) {
    signalProcessTree(child, 'SIGKILL');
    const killDeadline = Date.now() + 5_000;
    while (processTreeExists(child) && Date.now() < killDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

async function crashChild(child: ChildProcess, name: string): Promise<void> {
  if (!processTreeExists(child)) {
    throw new Error(`${name} exited before the crash was injected`);
  }
  signalProcessTree(child, 'SIGKILL');
  const deadline = Date.now() + 5_000;
  while (processTreeExists(child) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (processTreeExists(child)) {
    throw new Error(`${name} process tree survived SIGKILL`);
  }
}

async function crashProcess(child: ChildProcess, name: string): Promise<void> {
  // A child killed BY signal has exitCode null but signalCode set; missing
  // that branch kills a pid that no longer exists and throws raw ESRCH.
  // シグナルで kill された子は exitCode が null で signalCode がセットされる。この分岐を
  // 見落とすと存在しない pid を kill しようとして、生の ESRCH 例外が投げられる。
  if (child.pid === undefined || childExited(child)) {
    throw new Error(`${name} exited before the crash was injected`);
  }
  process.kill(child.pid, 'SIGKILL');
  const deadline = Date.now() + 5_000;
  while (!childExited(child) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (!childExited(child)) {
    throw new Error(`${name} survived SIGKILL`);
  }
}

const allocatedPorts = new Set<number>();

// 【補足】ポート 0 で listen して OS に空きポートを割り当てさせ、すぐ閉じてその番号を返す。
// 同じ実行内で同じ番号を 2 回配らないよう allocatedPorts で重複を避ける（重複なら再帰で取り直し）。
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('Could not allocate a loopback port');
  }
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  if (allocatedPorts.has(address.port)) return freePort();
  allocatedPorts.add(address.port);
  return address.port;
}

// 【補足】Harness と Runtime Broker の間に挟む障害注入用 HTTP プロキシのハンドル。
// baseUrl に向けて Harness を設定すると、全リクエストが記録（observations）されつつ転送される。
type HeldExecutionStartProxy = {
  baseUrl: string;
  close: () => Promise<void>;
  heldPath: () => string | undefined;
  observations: () => string[];
  // C3: every Runtime cleanup release is refused until allowRelease(), so
  // the doomed generation cannot discharge its own cleanup debt before the
  // crash lands.
  // C3: allowRelease() が呼ばれるまで Runtime のクリーンアップ解放（release）をすべて拒否する。
  // これにより、破棄予定の世代がクラッシュ前に自分のクリーンアップ負債を片付けてしまうことを防ぐ。
  releaseFailureCount: () => number;
  releaseSuccessCount: () => number;
  allowRelease: () => void;
};

// 【補足】上記プロキシを起動する。動作:
// 1. リクエスト本文を全部読み、`METHOD path received` を記録
// 2. failRelease 時、`...:release`（`:release-mount` は除く）を allowRelease() まで 500 で拒否
// 3. holdExecutionStart 時、ツール実行開始 `POST .../executions/...:start` に応答せず保留する
//    （＝ツールが「実行中」のまま止まった状態を作り、その間に所有者をクラッシュ/交代させる）
// 4. それ以外は fetch で上流（targetOrigin）へ転送し、ホップ単位のヘッダーを除いて応答を返す
async function startHeldExecutionStartProxy(
  targetOrigin: string,
  holdExecutionStart = true,
  failRelease = false,
): Promise<HeldExecutionStartProxy> {
  let heldPath: string | undefined;
  const observations: string[] = [];
  let closed = false;
  let releaseAllowed = !failRelease;
  let releaseFailureCount = 0;
  let releaseSuccessCount = 0;
  const server: Server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const target = new URL(request.url ?? '/', targetOrigin);
      const method = request.method ?? 'GET';
      observations.push(`${method} ${target.pathname} received`);
      if (
        failRelease &&
        method === 'POST' &&
        target.pathname.endsWith(':release') &&
        !target.pathname.endsWith(':release-mount')
      ) {
        if (!releaseAllowed) {
          releaseFailureCount += 1;
          observations.push(`${method} ${target.pathname} refused`);
          response.writeHead(500, { 'content-type': 'application/json' });
          response.end('{"error":"e2e_cleanup_release_failed"}');
          return;
        }
        releaseSuccessCount += 1;
      }
      if (
        holdExecutionStart &&
        method === 'POST' &&
        target.pathname.includes('/executions/') &&
        target.pathname.endsWith(':start')
      ) {
        heldPath ??= target.pathname;
        observations.push(`${method} ${target.pathname} held`);
        request.socket.once('close', () => response.destroy());
        return;
      }
      const headers = new Headers();
      for (const [name, value] of Object.entries(request.headers)) {
        if (
          value === undefined ||
          [
            'connection',
            'content-length',
            'host',
            'transfer-encoding',
          ].includes(name)
        ) {
          continue;
        }
        headers.set(name, Array.isArray(value) ? value.join(', ') : value);
      }
      const body = Buffer.concat(chunks);
      const upstream = await fetch(target, {
        method,
        headers,
        ...(['GET', 'HEAD'].includes(method) ? {} : { body }),
      });
      const upstreamBody = Buffer.from(await upstream.arrayBuffer());
      observations.push(
        `${method} ${target.pathname}${target.search} ${upstream.status}${
          upstream.ok ? '' : ` ${upstreamBody.toString('utf8').slice(0, 500)}`
        }`,
      );
      const responseHeaders: Record<string, string> = {};
      upstream.headers.forEach((value, name) => {
        if (
          ![
            'connection',
            'content-encoding',
            'content-length',
            'transfer-encoding',
          ].includes(name)
        ) {
          responseHeaders[name] = value;
        }
      });
      response.writeHead(upstream.status, responseHeaders);
      response.end(upstreamBody);
    })().catch((error: unknown) => {
      if (response.destroyed) return;
      if (!response.headersSent) response.writeHead(502);
      response.end(String(error));
    });
  });
  const port = await freePort();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('Held Runtime Broker proxy omitted its address');
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    heldPath: () => heldPath,
    observations: () => [...observations],
    releaseFailureCount: () => releaseFailureCount,
    releaseSuccessCount: () => releaseSuccessCount,
    allowRelease: () => {
      releaseAllowed = true;
      observations.push('release allowed');
    },
    close: async () => {
      if (closed) return;
      closed = true;
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

// A 202 only admits the response operation (`PENDING` / `JAVA_DURABLE`);
// the Action row stays `requested` until the coordinator's delivery commits
// the decision. The after-decision barrier must therefore read the durable
// row, not the HTTP answer.
// 202 応答は応答操作（`PENDING` / `JAVA_DURABLE`）を受け付けたことを示すだけで、
// Action 行はコーディネーターの配送が決定をコミットするまで `requested` のまま。
// したがって after-decision バリアは HTTP 応答ではなく DB の永続行を読んで判定しなければならない。
// 【補足】row は mysql CLI のタブ区切り 1 行（state, 受領証の有無, ダイジェストの有無）。
function approvalDecisionCommitted(row: string): boolean {
  const [state, receipt, digest] = row.split('\t');
  return state === 'decided' && receipt === '1' && digest === '1';
}

// The control plane answers 202 only after the decision or admission is
// committed, so dropping the reply here is a lost response, not a weaker
// request: the server keeps the committed row, and the caller retries the
// same Idempotency-Key and must land on that original command.
// コントロールプレーンは決定（decision）や受付（admission）をコミットしてから 202 を返す。
// ここで応答を捨てるのは「応答の喪失」を再現するためで、リクエストを弱めているわけではない。
// サーバーはコミット済みの行を保持しており、呼び出し側は同じ Idempotency-Key で再試行して、
// 元のコマンドに着地しなければならない（冪等性の検証）。
function postAndDropReply(
  url: string,
  body: string,
  headers: Record<string, string>,
): Promise<void> {
  const target = new URL(url);
  return new Promise<void>((resolve, reject) => {
    const request = httpRequest({
      hostname: target.hostname,
      port: target.port,
      path: `${target.pathname}${target.search}`,
      method: 'POST',
      headers: { ...headers, 'content-length': Buffer.byteLength(body) },
    });
    request.once('response', (response) => {
      // Destroy the reply unread: the caller must behave as if the answer
      // never arrived, while the committed row stays on the server. A
      // non-202 answer means nothing was committed, so the loss would prove
      // nothing about the retry.
      // 応答を読まずに破棄する。呼び出し側は「応答が届かなかった」ものとして振る舞い、
      // サーバー上にはコミット済みの行が残る。202 以外なら何もコミットされていないので、
      // 応答を失わせても再試行について何も証明できない（だからエラーにする）。
      if (response.statusCode !== 202) {
        response.destroy();
        reject(
          new Error(
            `Lost-reply probe expected 202 from ${target.pathname}, got ${response.statusCode}`,
          ),
        );
        return;
      }
      response.once('error', () => {});
      response.destroy();
      resolve();
    });
    request.once('error', reject);
    request.end(body);
  });
}

// 【補足】Session Store 前段プロキシで注入する終端（turn.settled）コミットの障害種別。
// 'drop-reply' = 上流でコミットされたが応答だけ捨てる / 'reject' = 上流に届けず 500 で拒否する。
type StoreTerminalFault = 'drop-reply' | 'reject';
type StoreFaultProxy = {
  baseUrl: string;
  observations: () => string[];
  armTerminal: (sessionId: string, fault: StoreTerminalFault) => void;
  terminalFaulted: () => boolean;
  terminalRejectCount: () => number;
  terminalAcceptCount: () => number;
  allowTerminal: () => void;
  close: () => Promise<void>;
};

// C1/C2: the Harness reaches the Session Store over the URL the control
// plane advertises. This proxy fronts that boundary so one matching
// `turn.settled` commit can lose its reply (committed, not delivered) or
// be refused before it lands (payable checkpoint, terminal missing).
// C1/C2: Harness はコントロールプレーンが通知する URL 経由で Session Store にアクセスする。
// このプロキシをその境界の前に置き、条件に一致する `turn.settled` コミット 1 件について、
// 応答を失わせる（コミット済みだが届かない）か、到達前に拒否する（チェックポイントは
// 支払い可能だが終端が欠落）かを選べるようにする。
// 【補足】armTerminal() で対象セッションと障害種別を「装填」し、allowTerminal() で解除する。
// 装填されていない間は単なる透過プロキシとして動く。
function startStoreFaultProxy(targetOrigin: string): Promise<StoreFaultProxy> {
  return (async () => {
    let armed: { sessionId: string; fault: StoreTerminalFault } | undefined;
    let terminalFaulted = false;
    let terminalAllowed = false;
    let terminalRejectCount = 0;
    let terminalAcceptCount = 0;
    let closed = false;
    const observations: string[] = [];
    const server: Server = createServer((request, response) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const body = Buffer.concat(chunks);
        const target = new URL(request.url ?? '/', targetOrigin);
        const method = request.method ?? 'GET';
        const commit = target.pathname.match(
          /^\/internal\/managed-session-store\/v1\/sessions\/([^/]+)\/transactions:commit(?:-v2)?$/,
        );
        const sessionId = commit ? decodeURIComponent(commit[1]) : undefined;
        const terminal =
          armed !== undefined &&
          sessionId === armed.sessionId &&
          commitCarriesTurnSettled(body);
        if (terminal && armed?.fault === 'reject' && !terminalAllowed) {
          terminalRejectCount += 1;
          terminalFaulted = true;
          observations.push(`${method} ${target.pathname} rejected`);
          response.writeHead(500, { 'content-type': 'application/json' });
          response.end('{"error":"e2e_terminal_commit_failed"}');
          return;
        }
        const headers = new Headers();
        for (const [name, value] of Object.entries(request.headers)) {
          if (
            value === undefined ||
            [
              'connection',
              'content-length',
              'host',
              'transfer-encoding',
            ].includes(name)
          ) {
            continue;
          }
          headers.set(name, Array.isArray(value) ? value.join(', ') : value);
        }
        const upstream = await fetch(target, {
          method,
          headers,
          ...(['GET', 'HEAD'].includes(method) ? {} : { body }),
        });
        const upstreamBody = Buffer.from(await upstream.arrayBuffer());
        if (terminal) {
          if (armed?.fault === 'drop-reply' && !terminalAllowed) {
            // Keep dropping every bounded retry until the crash. Arm the
            // barrier only on a confirmed 200: a rejected first commit did
            // not land, and letting it pass would turn C1 into C2 while the
            // later compensation satisfies the final accept count.
            // クラッシュするまで、上限付き再試行のたびに応答を捨て続ける。バリア（terminalFaulted）
            // を立てるのは上流が 200 を返したことを確認できたときだけ。拒否された初回コミットは
            // 着地していないので、それを通すと C1 が C2 に変わってしまい、しかも後の補償処理で
            // 最終的な受理回数の検証を満たしてしまう（誤って合格する）。
            if (upstream.status === 200) {
              terminalFaulted = true;
              terminalAcceptCount += 1;
              observations.push(
                `${method} ${target.pathname} forwarded 200 dropped reply`,
              );
            } else {
              observations.push(
                `${method} ${target.pathname} forwarded ${upstream.status} dropped reply (not committed)`,
              );
            }
            response.destroy();
            return;
          }
          if (upstream.status === 200) terminalAcceptCount += 1;
        }
        observations.push(
          `${method} ${target.pathname} forwarded ${upstream.status}`,
        );
        const responseHeaders: Record<string, string> = {};
        upstream.headers.forEach((value, name) => {
          if (
            ![
              'connection',
              'content-encoding',
              'content-length',
              'transfer-encoding',
            ].includes(name)
          ) {
            responseHeaders[name] = value;
          }
        });
        response.writeHead(upstream.status, responseHeaders);
        response.end(upstreamBody);
      })().catch((error: unknown) => {
        if (response.destroyed) return;
        if (!response.headersSent) response.writeHead(502);
        response.end(String(error));
      });
    });
    const port = await freePort();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    return {
      baseUrl: `http://127.0.0.1:${port}`,
      observations: () => [...observations],
      armTerminal: (sessionId, fault) => {
        armed = { sessionId, fault };
        terminalFaulted = false;
        terminalAllowed = false;
        observations.push(`armed ${fault} for ${sessionId}`);
      },
      terminalFaulted: () => terminalFaulted,
      terminalRejectCount: () => terminalRejectCount,
      terminalAcceptCount: () => terminalAcceptCount,
      allowTerminal: () => {
        terminalAllowed = true;
        observations.push('terminal commits allowed');
      },
      close: async () => {
        if (closed) return;
        closed = true;
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        });
      },
    };
  })();
}

// 【補足】Session Store へのコミット要求の本文を調べ、ターン終了イベント（turn.settled）を
// 含むかを判定する。本文は JSON で、recordBytesBase64 に JSON Lines（1 行 1 レコード）が
// Base64 で入っている。解析できなければ false（＝障害注入の対象外）。
function commitCarriesTurnSettled(body: Buffer): boolean {
  try {
    const parsed = JSON.parse(body.toString('utf8')) as {
      recordBytesBase64?: unknown;
    };
    if (typeof parsed.recordBytesBase64 !== 'string') return false;
    const records = Buffer.from(parsed.recordBytesBase64, 'base64').toString(
      'utf8',
    );
    return records.split('\n').some((line) => {
      if (!line.trim()) return false;
      const record = JSON.parse(line) as {
        subtype?: unknown;
        managedSession?: { kind?: unknown };
      };
      return (
        record.subtype === 'managed_session_event_v1' &&
        record.managedSession?.kind === 'turn.settled'
      );
    });
  } catch {
    return false;
  }
}

// 【補足】ポーリング待機の汎用ヘルパー（このファイルで最も多用される）。
// predicate が true を返すまで 100ms 間隔で繰り返し、timeoutMs を超えたら最後のエラーと
// 監視中の子プロセスのログを添えて例外を投げる。途中で監視対象の子が終了した場合や
// SIGINT/SIGTERM を受けた場合は即座に失敗する。predicate には残り時間（ms）が渡されるので、
// runMysql などのタイムアウトを残り予算に合わせられる。
async function waitUntil(
  name: string,
  predicate: (remainingMs: number) => Promise<boolean> | boolean,
  timeoutMs: number,
  child?: Child | Child[],
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const watched =
    child === undefined ? [] : Array.isArray(child) ? child : [child];
  let lastError: unknown;
  let lastErrorPredatesStall = false;
  // Identity, not text: matching the rendered message would let a reworded
  // sentinel silently invert the error precedence in the catch below.
  // 文字列ではなくオブジェクトの同一性（identity）で判定する。表示メッセージで照合すると、
  // 文言を変えただけで下の catch のエラー優先順位が黙って逆転してしまうため。
  const stall = new Error(`${name} predicate stalled`);
  while (Date.now() < deadline) {
    if (receivedSignal) throw new Error(`Interrupted by ${receivedSignal}`);
    for (const each of watched) {
      if (childExited(each.child)) {
        throw new Error(`${name} exited early: ${each.name}\n${each.log()}`);
      }
    }
    try {
      // Bound one iteration against the remaining deadline: a hung
      // predicate must not outlive timeoutMs, and its last error must
      // surface instead of vanishing into "did not become ready". unref the
      // stall timer: a quick success must not keep the event loop (and this
      // runner) alive until the discarded timeout fires. The race bounds
      // only an asynchronous predicate — a synchronous one blocks the event
      // loop, so the remaining budget is handed to the predicate for its
      // own probe timeout.
      // 1 回の反復を残りの期限で区切る。ハングした predicate が timeoutMs を超えて生き延びては
      // ならず、その最後のエラーは「did not become ready」に埋もれず表に出るべき。停止検知タイマーは
      // unref() する（素早く成功したとき、捨てられたタイマーのせいでイベントループ＝このランナーが
      // 終了できなくなるのを防ぐ）。Promise.race で区切れるのは非同期 predicate だけで、同期 predicate は
      // イベントループを塞ぐため、残り予算を predicate に渡して自前のタイムアウトに使わせる。
      const ready = await Promise.race([
        Promise.resolve().then(() =>
          predicate(Math.max(1, deadline - Date.now())),
        ),
        new Promise<boolean>((_, reject) => {
          // Floor the bound: the final iteration can start with a sliver of
          // budget left, and a poll that would answer just past the deadline
          // must resolve the wait, not be discarded and misreported as a
          // wedged predicate. The clamp re-admits up to ~500ms of overshoot
          // on a genuinely wedged poll — the same trade runMysql's probe
          // timeout floor makes for the synchronous path.
          // 上限に下限（500ms）を設ける。最後の反復はわずかな予算しか残っていないことがあり、
          // 期限の直後に答えるはずのポーリングは、捨てられて「固まった predicate」と誤報告される
          // のではなく待機を完了させるべき。この下限により、本当に固まった場合は最大 ~500ms 超過を
          // 許すことになるが、これは同期経路で runMysql のタイムアウト下限が行うのと同じ取引。
          const stallTimer = setTimeout(
            () => reject(stall),
            Math.max(500, deadline - Date.now()),
          );
          stallTimer.unref();
        }),
      ]);
      if (ready) return;
      // The predicate answered; an error from an earlier phase no longer
      // describes the state the deadline found.
      // predicate は応答した（false だった）。以前のフェーズのエラーは、期限時点の状態を
      // もう表していないので消す。
      lastError = undefined;
    } catch (error) {
      // Prefer the cause an undici fetch rejection carries (its own message
      // is "fetch failed"). A real predicate error wins over the synthetic
      // stall; when the stall is what the deadline found, the older error
      // is reported as predating it instead of posing as the final state.
      // undici の fetch の reject が持つ cause を優先する（fetch 自体のメッセージは「fetch failed」
      // だけで役に立たない）。本物の predicate エラーは人工的な stall より優先。期限時点で
      // stall だった場合、それより古いエラーは「最終状態」のふりをせず「stall 以前のもの」と報告する。
      if (error instanceof Error && error.cause instanceof Error) {
        lastError = error.cause;
      } else if (error !== stall) {
        lastError = error;
      } else if (lastError === undefined) {
        lastError = error;
      } else {
        lastErrorPredatesStall = true;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  // A non-Error rejection (a status string, a library object) is still
  // the last thing the predicate said: inspect it so the content survives —
  // String() renders a plain object as "[object Object]".
  // Error 以外の reject（ステータス文字列やライブラリのオブジェクト）も predicate が最後に
  // 言ったことなので、inspect() で中身を残す。String() だと素のオブジェクトは
  // "[object Object]" になってしまう。
  let cause = '';
  if (lastError instanceof Error) {
    cause = `: ${lastError.message}`;
  } else if (lastError !== undefined) {
    try {
      cause = `: ${inspect(lastError)}`;
    } catch {
      cause = `: ${String(lastError)}`;
    }
  }
  if (lastErrorPredatesStall) {
    cause = `: predicate stalled; last error before the stall${cause}`;
  }
  throw new Error(
    `${name} did not become ready${cause}\n${watched.map((each) => each.log()).join('\n')}`,
  );
}

// MySQL reads $HOME/.mylogin.cnf even when option files are disabled,
// so a mysql_config_editor credential on a developer's machine would
// silently auth-connect to the scratch empty-password server — and an
// exported MYSQL_PWD (read as the password) or MYSQL_TEST_LOGIN_FILE
// (relocates .mylogin.cnf ahead of $HOME, past --no-defaults) does the
// same. Client invocations run against an isolated environment instead of
// inheriting the real one: an empty HOME under the runner's one scratch
// root, so the finally reclaims it and QWEN_MANAGED_E2E_KEEP_TMP=1 keeps
// it for inspection, with both credential variables stripped.
//
// 日本語
// MySQL クライアントはオプションファイルを無効にしても $HOME/.mylogin.cnf を読む。そのため
// 開発者のマシンに mysql_config_editor の資格情報があると、使い捨ての空パスワードサーバーに
// 黙ってその資格情報で接続しに行ってしまう。MYSQL_PWD（パスワードとして読まれる）や
// MYSQL_TEST_LOGIN_FILE（.mylogin.cnf の場所を $HOME より優先して変え、--no-defaults も素通りする）
// が export されていても同様。そこでクライアント呼び出しは実環境を継承せず隔離環境で行う:
// HOME はランナーの一時ルート配下の空ディレクトリ（finally で回収され、
// QWEN_MANAGED_E2E_KEEP_TMP=1 なら調査用に残る）とし、上記 2 つの資格情報変数は削除する。
const mysqlClientHome = path.join(temporary, 'mysql-client-home');
mkdirSync(mysqlClientHome, { recursive: true });
const mysqlClientEnv: NodeJS.ProcessEnv = {
  ...process.env,
  HOME: mysqlClientHome,
};
delete mysqlClientEnv['MYSQL_PWD'];
delete mysqlClientEnv['MYSQL_TEST_LOGIN_FILE'];

// 【補足】mysql CLI を同期実行（spawnSync）して SQL を流し、結果を文字列で返す。
// --batch --skip-column-names により、結果は「行は改行、列はタブ区切り」の素朴なテキストになる。
// 呼び出し側は split('\n') / split('\t') で解析する。DB の状態を直接見て検証するための中核ヘルパー。
function runMysql(port: number, sql: string, timeoutMs = 10_000): string {
  const result = spawnSync(
    mysql,
    [
      // First argument, honored only there: a developer's ~/.my.cnf client
      // options must not auth-fail a scratch empty-password server.
      // 最初の引数でなければ効かない。開発者の ~/.my.cnf のクライアント設定のせいで、
      // 使い捨ての空パスワードサーバーへの認証が失敗してはならない。
      '--no-defaults',
      '--protocol=tcp',
      '--host=127.0.0.1',
      `--port=${port}`,
      '--user=root',
      '--batch',
      '--skip-column-names',
      '--execute',
      sql,
    ],
    {
      encoding: 'utf8',
      env: mysqlClientEnv,
      // waitUntil hands the lease polls its remaining budget, and the final
      // iteration can shrink it below one client round trip; floor the probe
      // timeout so the last poll is never handed less than it can cost. The
      // clamp re-admits up to ~2s of overshoot per wedged poll, against the
      // ~10s the budget threading set out to remove.
      // waitUntil はリース確認のポーリングに残り予算を渡すが、最後の反復ではそれが
      // クライアント 1 往復分より小さくなりうる。最後のポーリングに必要最低限の時間が渡るよう
      // タイムアウトに下限（2 秒）を設ける。固まったポーリング 1 回につき最大 ~2 秒の超過を許すが、
      // 予算の受け渡しで取り除こうとした ~10 秒に比べれば小さい。
      timeout: Math.max(2_000, timeoutMs),
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  // A timed-out spawn sets error and leaves status null with empty stderr:
  // surface the spawn-level reason, or a wedge reads as a bare
  // "MySQL command failed: ".
  // タイムアウトした spawn は error をセットし、status は null・stderr は空のまま。
  // spawn レベルの理由を表に出さないと、固まった場合も中身のない
  // "MySQL command failed: " としか読めない。
  if (result.error) {
    throw new Error(`MySQL command failed: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`MySQL command failed: ${result.stderr}`);
  }
  return result.stdout.trim();
}

// 【補足】DB に保存されたメッセージリソースを検証し、期待する回答テキストを持つ assistant
// メッセージがちょうど 1 件あることを確かめる。手順:
// 1. ma_resource から managed-message 系リソースを全件取得（本体は HEX）
// 2. 各行の byte_length・sha256・64KB 上限（インライン保存の上限）を検証
// 3. managed-message-chunks（分割マニフェスト）は parts を連結して元の本文を復元
// 4. assistant かつテキストが expected と一致するものが 1 件、マニフェストも 1 件であること
// 巨大出力（--big-output）でチャンク分割保存が正しく行われたかの確認にも使われる。
function assertStoredAnswer(
  port: number,
  tenant: string,
  sessionId: string,
  expected: string,
): void {
  const rows = runMysql(
    port,
    `SELECT resource_id, kind, byte_length, sha256, HEX(inline_bytes) FROM qwen_managed_agent.ma_resource WHERE tenant_id=${sqlString(tenant)} AND session_id=${sqlString(sessionId)} AND kind IN ('managed-message', 'managed-message-chunks', 'managed-message-part')`,
  ).split('\n');
  const bodies = new Map<string, { kind: string; bytes: Buffer }>();
  for (const row of rows) {
    const [id, kind, length, digest, hex] = row.split('\t');
    const bytes = Buffer.from(hex ?? '', 'hex');
    const actualDigest = createHash('sha256').update(bytes).digest('hex');
    let reason: string | undefined;
    if (!id) reason = 'missing resource id';
    else if (!kind) reason = 'missing resource kind';
    else if (!hex || hex === 'NULL') reason = 'missing inline bytes';
    else if (bytes.length !== Number(length))
      reason = `byte_length=${length} actual=${bytes.length}`;
    else if (actualDigest !== digest)
      reason = `sha256=${digest} actual=${actualDigest}`;
    else if (bytes.length > 65_536)
      reason = `inline body ${bytes.length}B exceeds 65536B`;
    if (reason) {
      throw new Error(
        `Stored message resource failed validation: kind=${kind ?? 'unknown'} id=${id ?? 'unknown'} ${reason}`,
      );
    }
    bodies.set(id, { kind, bytes });
  }
  const records = [...bodies.entries()]
    .filter(([, { kind }]) => kind !== 'managed-message-part')
    .map(([id, { kind, bytes }]) => {
      if (kind === 'managed-message-chunks') {
        let manifest: { parts: Array<{ resourceId: string }> };
        try {
          manifest = JSON.parse(bytes.toString('utf8')) as typeof manifest;
        } catch {
          throw new Error(
            `Stored message manifest is invalid JSON: kind=${kind} id=${id}`,
          );
        }
        bytes = Buffer.concat(
          manifest.parts.map((part) => {
            const stored = bodies.get(part.resourceId);
            if (stored?.kind !== 'managed-message-part')
              throw new Error(
                `Stored message part is missing: kind=managed-message-part id=${part.resourceId} manifest=${id}`,
              );
            return stored.bytes;
          }),
        );
      }
      try {
        return JSON.parse(bytes.toString('utf8')) as {
          type: string;
          uuid: string;
          parentUuid: string;
          message?: { parts?: Array<{ text?: string }> };
        };
      } catch {
        throw new Error(
          `Stored message ${kind === 'managed-message-chunks' ? 'joined-chunk' : 'inline'} record is invalid JSON: kind=${kind} id=${id}`,
        );
      }
    });
  const answers = records.filter(
    (record) =>
      record.type === 'assistant' &&
      record.message?.parts?.map((part) => part.text ?? '').join('') ===
        expected,
  );
  if (answers.length !== 1 || !answers[0].uuid || !answers[0].parentUuid)
    throw new Error('Stored answer is incomplete or duplicated');
  const manifests = [...bodies.values()].filter(
    ({ kind }) => kind === 'managed-message-chunks',
  );
  if (manifests.length !== 1)
    throw new Error(
      `Expected exactly one managed-message-chunks manifest, found ${manifests.length}`,
    );
}

// B3a: assert the crash window from the same durable journal the recovery
// reader reads, not from the hook's log line. The window's left boundary is
// the post-tool main attempt's usage-only Finished marker (state
// output_committed); its right boundary is the assistant message.committed
// that has not landed yet. This mirrors findHostedCommittedModelOutput's own
// discriminator — a latest main attempt that is not output_committed, or an
// assistant commit at/after that attempt, both fall outside the window — so a
// hold moved above the Finished commit reds here instead of passing vacuously
// (the recovery reader also accepts a saved request whose attempt is still
// started, so request count / parity / answer equality cannot tell that
// earlier crash apart from B3a). The journal is UTF-8 JSON Lines in
// ma_session_journal_tx.record_bytes; read it back as HEX like the stored
// answer probe so embedded newlines never split a row.
//
// 日本語
// B3a: クラッシュの時間窓を、フックのログ行ではなく、回復処理の読み手が読むのと同じ永続ジャーナル
// から検証する。窓の左端は、ツール実行後のメイン試行（main attempt）の usage のみの Finished
// マーカー（状態 output_committed）、右端はまだ着地していない assistant の message.committed。
// これは findHostedCommittedModelOutput 自身の判別条件を写したもの — 最新のメイン試行が
// output_committed でない場合や、その試行以降に assistant のコミットがある場合は、どちらも窓の外。
// これにより、保留地点（hold）が Finished コミットより前に移動した場合はここで赤く失敗し、
// 空虚に合格することがない（回復処理は試行がまだ started の保存済みリクエストも受け入れるので、
// リクエスト数・パリティ・回答の一致だけではその早すぎるクラッシュと B3a を区別できない）。
// ジャーナルは ma_session_journal_tx.record_bytes に UTF-8 の JSON Lines で入っている。
// 保存済み回答の検証と同様に HEX で読み戻すので、埋め込まれた改行で行が割れることはない。
function finishedBeforeCommitWindow(
  port: number,
  sessionFilter: string,
  promptId: string,
): { attemptId: string; attemptSequence: number } {
  const events = readJournalManagedEvents(port, sessionFilter)
    .filter((event) => typeof event.sequence === 'number')
    .map((event) => ({
      kind: event.kind,
      sequence: event.sequence as number,
      payload: event.payload ?? {},
    }));
  events.sort((a, b) => a.sequence - b.sequence);
  const mainAttempts = events.filter(
    (event) =>
      event.kind === 'model.attempt' &&
      typeof event.payload['attemptId'] === 'string' &&
      (event.payload['attemptId'] as string).startsWith(`${promptId}:main:`),
  );
  const latestAttempt = mainAttempts[mainAttempts.length - 1];
  if (!latestAttempt)
    throw new Error(
      `Finished-before-commit crash window has no main model attempt: promptId=${promptId}`,
    );
  if (latestAttempt.payload['state'] !== 'output_committed')
    throw new Error(
      `Finished-before-commit crash landed before the model Finished marker committed: attemptState=${String(latestAttempt.payload['state'])} attemptId=${String(latestAttempt.payload['attemptId'])}`,
    );
  const assistantCommit = events.find(
    (event) =>
      event.kind === 'message.committed' &&
      event.payload['role'] === 'assistant' &&
      event.sequence > latestAttempt.sequence,
  );
  if (assistantCommit)
    throw new Error(
      `Finished-before-commit crash landed after the assistant commit: commitSequence=${assistantCommit.sequence} attemptSequence=${latestAttempt.sequence}`,
    );
  return {
    attemptId: latestAttempt.payload['attemptId'] as string,
    attemptSequence: latestAttempt.sequence,
  };
}

// A3: read the recovered final batch plan the way recovery does — the latest
// hosted.batch.planned link for the batch, then its continuation resource —
// so the sibling order/identity assertion runs on the same durable plan the
// next generation resumed from, not on the execution store's row order.
// A3: 回復処理と同じ方法で、回復後の最終バッチ計画を読む — そのバッチの最新の
// hosted.batch.planned リンクを見て、次にその継続（continuation）リソースを読む。こうすることで、
// 兄弟ツールの順序・同一性の検証を、実行ストアの行順ではなく、次の世代が実際に再開に使った
// 永続的な計画そのものに対して行える。
interface SiblingFinalPlan {
  stage: string;
  calls: Array<{
    runtimeCallId: string;
    partIndex: number;
    prepareKey: string;
    requestDigest: string;
    actionId: string | null;
  }>;
}
function siblingFinalPlan(
  port: number,
  sessionFilter: string,
  batchId: string,
): SiblingFinalPlan {
  let planRef: { resourceId?: string } | undefined;
  let planSequence = -1;
  for (const event of readJournalManagedEvents(port, sessionFilter)) {
    if (
      typeof event.sequence !== 'number' ||
      event.kind !== 'hosted.batch.planned'
    )
      continue;
    const payload = event.payload ?? {};
    if (payload['batchId'] !== batchId) continue;
    if (event.sequence > planSequence) {
      planSequence = event.sequence;
      planRef = payload['planRef'] as { resourceId?: string } | undefined;
    }
  }
  if (!planRef?.resourceId)
    throw new Error(
      `Sibling recovery has no final batch plan link: batchId=${batchId}`,
    );
  const plan = JSON.parse(
    runMysql(
      port,
      `SELECT CONVERT(inline_bytes USING utf8mb4) FROM qwen_managed_agent.ma_resource WHERE ${sessionFilter} AND resource_id=${sqlString(planRef.resourceId)}`,
    ),
  );
  if (plan.stage !== 'final' || !Array.isArray(plan.calls))
    throw new Error(
      `Sibling recovered plan is not a final batch plan: stage=${String(plan.stage)}`,
    );
  return plan;
}

// B3: read the durable round and cost ledger the way recovery restores them.
// The round comes from the latest hosted-model-request (model.attempt.recoveryRef);
// the budget snapshot and per-model metrics are reverse-scanned from route/usage
// resources. Diagnostic usage keeps raw charged output separately from metrics.
// B3: 回復処理が復元するのと同じ方法で、永続化されたラウンド番号とコスト台帳を読む。
// ラウンドは最新の hosted-model-request（model.attempt.recoveryRef）から取り、予算スナップショットと
// モデルごとのメトリクスは route/usage リソースを新しい方から逆走査して得る。
// 診断用の usage は、課金対象の生の出力トークン数をメトリクスとは別に保持している。
interface B3RoundBudget {
  round: number;
  budget: unknown;
  models: unknown;
  rawOutputTokensTotal?: number;
}
function b3RoundAndBudget(port: number, sessionFilter: string): B3RoundBudget {
  const attempts = readJournalManagedEvents(port, sessionFilter)
    .filter(
      (event) =>
        event.kind === 'model.attempt' && typeof event.sequence === 'number',
    )
    .map((event) => ({
      sequence: event.sequence as number,
      payload: event.payload ?? {},
    }));
  attempts.sort((a, b) => a.sequence - b.sequence);
  if (attempts.length === 0) throw new Error('B3 window has no model attempt');
  const readResource = (ref: unknown): Record<string, unknown> | undefined => {
    const resourceId = (ref as { resourceId?: string } | null)?.resourceId;
    if (!resourceId) return undefined;
    // HEX + decode avoids the mysql --batch backslash escaping that would
    // corrupt the JSON's \" sequences — the saved request carries the full
    // system prompt, unlike the small approval-continuation plan.
    // HEX で取得してデコードすれば、mysql --batch のバックスラッシュエスケープで JSON の \" が
    // 壊れるのを避けられる。保存済みリクエストは（小さな承認継続計画と違い）システムプロンプト全体を含むため。
    const hex = runMysql(
      port,
      `SELECT HEX(inline_bytes) FROM qwen_managed_agent.ma_resource WHERE ${sessionFilter} AND resource_id=${sqlString(resourceId)}`,
    );
    if (!hex || hex === 'NULL') return undefined;
    return JSON.parse(Buffer.from(hex, 'hex').toString('utf8')) as Record<
      string,
      unknown
    >;
  };
  let round = -1;
  for (let i = attempts.length - 1; i >= 0; i -= 1) {
    const req = readResource(attempts[i].payload['recoveryRef']);
    if (req && typeof req['round'] === 'number') {
      round = req['round'];
      break;
    }
  }
  let budget: unknown;
  let models: unknown;
  let rawOutputTokensTotal: number | undefined;
  for (let i = attempts.length - 1; i >= 0; i -= 1) {
    for (const field of ['usageRef', 'routeRef']) {
      const saved = readResource(attempts[i].payload[field]);
      if (!saved) continue;
      if (budget === undefined && 'budget' in saved) budget = saved['budget'];
      if (models === undefined) {
        const statistics = saved['statistics'] as
          | {
              rawOutputTokensTotal: number;
              models: Array<{ key: string; metrics: unknown }>;
            }
          | undefined;
        if (statistics) {
          models = Object.fromEntries(
            statistics.models.map((model) => [model.key, model.metrics]),
          );
          rawOutputTokensTotal = statistics.rawOutputTokensTotal;
        } else if (saved['models']) models = saved['models'];
      }
    }
    if (budget !== undefined && models !== undefined) break;
  }
  if (round < 0) throw new Error('B3 window has no saved model-request round');
  return {
    round,
    budget: budget ?? null,
    models: models ?? null,
    ...(rawOutputTokensTotal === undefined ? {} : { rawOutputTokensTotal }),
  };
}

// B3: the turn cost snapshot and per-model token ledger must survive the
// replacement. The snapshot's NUMERIC budget must be present: a non-null
// snapshot with budget: null is a legal production state (no +Nk directive
// parsed), and an object-truthy guard would let null == null pass vacuously.
// The ledger may grow as the held round completes, but every crash-boundary
// model's output-token total must survive; an unrestored ledger is a truthy
// {}, so a null check alone would let a zeroed restore pass too.
//
// 日本語
// B3: ターンのコストスナップショットとモデルごとのトークン台帳は、所有者の交代後も残っていなければ
// ならない。スナップショットには「数値の」予算が入っている必要がある: budget: null の非 null
// スナップショットは本番でも正当な状態（+Nk 指定が解析されなかった）であり、オブジェクトが truthy か
// だけを見る検査では null == null で空虚に合格してしまう。台帳は保留中のラウンドが完了するにつれて
// 増えてよいが、クラッシュ境界時点の各モデルの出力トークン合計は失われてはならない。
// 復元されなかった台帳は truthy な {} なので、null チェックだけではゼロに戻った復元も合格してしまう。
function assertB3CostContinuity(
  before: B3RoundBudget,
  after: B3RoundBudget,
): void {
  const b3Budget = (before.budget as { budget?: number | null } | null)?.budget;
  if (b3Budget === null || b3Budget === undefined)
    throw new Error(
      `B3 crash-boundary turn budget was not exercised: ${JSON.stringify(before.budget)}`,
    );
  if (!isDeepStrictEqual(after.budget, before.budget))
    throw new Error(
      `B3 recovery reset the turn budget snapshot: before=${JSON.stringify(before.budget)} after=${JSON.stringify(after.budget)}`,
    );
  if (before.rawOutputTokensTotal !== undefined) {
    if (
      !Number.isFinite(before.rawOutputTokensTotal) ||
      before.rawOutputTokensTotal <= 0
    )
      throw new Error('B3 crash-boundary raw output ledger was not exercised');
    if (
      after.rawOutputTokensTotal === undefined ||
      !Number.isFinite(after.rawOutputTokensTotal) ||
      after.rawOutputTokensTotal < before.rawOutputTokensTotal
    )
      throw new Error('B3 recovery wiped the raw output ledger');
  }
  const b3ModelsBefore = (before.models ?? {}) as Record<
    string,
    { tokens?: { candidates?: number } }
  >;
  const b3ModelsAfter = (after.models ?? {}) as Record<
    string,
    { tokens?: { candidates?: number } }
  >;
  const b3LedgerEntries = Object.entries(b3ModelsBefore);
  if (
    b3LedgerEntries.length === 0 ||
    b3LedgerEntries.every(
      ([, metric]) => (metric.tokens?.candidates ?? 0) === 0,
    )
  )
    throw new Error(
      'B3 crash-boundary per-model token ledger is empty: the fixture did not exercise the ledger',
    );
  for (const [model, metric] of b3LedgerEntries) {
    const beforeTokens = metric.tokens?.candidates ?? 0;
    const afterTokens = b3ModelsAfter[model]?.tokens?.candidates ?? 0;
    if (afterTokens < beforeTokens)
      throw new Error(
        `B3 recovery wiped the per-model token ledger: model=${model} before=${beforeTokens} after=${afterTokens}`,
      );
  }
}

// The text-delta selector shared by deltaSequences (which throws on an empty
// match) and b2DeltaIdentity (which tolerates it): one filter, two policies.
// テキスト差分（delta）イベントの抽出処理を、deltaSequences（一致 0 件なら例外）と
// b2DeltaIdentity（0 件を許容）で共有する。フィルターは 1 つ、扱い方は 2 通り。
function textDeltas(events: PublicEvent[], text: string): PublicEvent[] {
  return events.filter(
    (event) =>
      event.type === 'item.output_text.delta' &&
      eventText(event).includes(text),
  );
}

// B2: one identity group per prefix text — the item/part ids the public deltas
// carried while that prefix was live. After retraction the reload view blanks
// those deltas, so the dead generations' identities survive only in the live
// SSE capture; that is what makes the live view load-bearing.
// B2: 接頭辞テキストごとに 1 つの識別子グループ — その接頭辞が生きていた間に公開 delta が持っていた
// item/part の ID。撤回（retraction）後に再読み込みしたビューではそれらの delta は空白化されるので、
// 死んだ世代の識別子はライブ SSE の記録にしか残らない。だからライブビューの検証が不可欠になる。
function b2DeltaIdentity(
  events: PublicEvent[],
  text: string,
): { itemIds: string[]; partIds: string[]; sequences: number[] } {
  const deltas = textDeltas(events, text);
  const distinct = (values: Array<string | null | undefined>): string[] => [
    ...new Set(values.filter((id): id is string => typeof id === 'string')),
  ];
  return {
    itemIds: distinct(deltas.map((event) => event.item_id)),
    partIds: distinct(deltas.map((event) => event.content_part_id)),
    sequences: deltas.map((event) => event.sequence),
  };
}

// The journal HEX decode shared by every window/identity reader: --batch text
// would escape backslashes and corrupt the JSON, so rows are read as HEX and
// decoded here, once.
// ジャーナルの HEX デコードを、時間窓・識別子を読むすべての関数で共有する。--batch のテキスト出力は
// バックスラッシュをエスケープして JSON を壊すので、行は HEX で読み、ここで 1 回だけデコードする。
// 【補足】戻り値は managed_session_event_v1 レコードの managedSession 部分（kind / sequence / payload）
// の配列。Harness が Session Store に書いたイベントの永続ログを、DB から直接再構成したもの。
function readJournalManagedEvents(
  port: number,
  sessionFilter: string,
): Array<{
  kind?: unknown;
  sequence?: unknown;
  payload?: Record<string, unknown>;
}> {
  const rows = runMysql(
    port,
    `SELECT HEX(record_bytes) FROM qwen_managed_agent.ma_session_journal_tx WHERE ${sessionFilter} ORDER BY first_sequence`,
  ).split('\n');
  const events: Array<{
    kind?: unknown;
    sequence?: unknown;
    payload?: Record<string, unknown>;
  }> = [];
  for (const row of rows) {
    if (!row || row === 'NULL') continue;
    for (const line of Buffer.from(row, 'hex').toString('utf8').split('\n')) {
      if (!line) continue;
      const record = JSON.parse(line) as {
        subtype?: unknown;
        managedSession?: {
          kind?: unknown;
          sequence?: unknown;
          payload?: Record<string, unknown>;
        };
      };
      if (record.subtype !== 'managed_session_event_v1') continue;
      if (record.managedSession) events.push(record.managedSession);
    }
  }
  return events;
}

// B2: the original prompt's model attempts, oldest first. Each streaming
// generation must open a new attemptId.
// B2: 元のプロンプトに対するモデル試行（model attempt）を古い順に返す。
// ストリーミングの各世代は新しい attemptId を開始していなければならない。
function b2ModelAttempts(
  port: number,
  sessionFilter: string,
  promptId: string,
): Array<{ attemptId: string; state: string; sequence: number }> {
  const attempts: Array<{
    attemptId: string;
    state: string;
    sequence: number;
  }> = [];
  for (const event of readJournalManagedEvents(port, sessionFilter)) {
    if (event.kind !== 'model.attempt' || typeof event.sequence !== 'number')
      continue;
    const attemptId = event.payload?.['attemptId'];
    if (
      typeof attemptId !== 'string' ||
      !attemptId.startsWith(`${promptId}:main:`)
    )
      continue;
    attempts.push({
      attemptId,
      state: String(event.payload?.['state'] ?? ''),
      sequence: event.sequence,
    });
  }
  return attempts.sort((a, b) => a.sequence - b.sequence);
}

interface B2SseCapture {
  events: PublicEvent[];
  lastId: string;
}

// Open SSE observers must not hold the process open when the arm fails early:
// the main finally aborts whatever is still pending.
// シナリオが早期に失敗したとき、開いたままの SSE 監視がプロセスを終了させない状態にしてはならない。
// メインの finally が、まだ保留中のものをすべて中断（abort）する。
const b2SseObservers = new Set<SseObserver>();

// B2: read the public SSE view through the shared SseObserver (wire-format
// assertions included). One connection stays open across the Harness crashes
// (the stream is control-plane-owned and reconciles from after=0 on connect).
// `until` is a PROGRESS signal, not the exit: after it first holds, a bounded
// drain window keeps reading so a double-projected terminal is still observed
// (R1-2). SseObserver and waitUntil are free identifiers so behavioural tests
// inject stubs.
//
// 日本語
// B2: 共有の SseObserver（ワイヤーフォーマットの検証込み）を通して公開 SSE ビューを読む。
// 1 本の接続を Harness のクラッシュをまたいで開いたままにする（ストリームはコントロールプレーンが
// 所有し、接続時に after=0 から整合（reconcile）される）。`until` は「進捗」の合図であって終了条件
// ではない: 最初に成立した後も、上限付きの排出（drain）時間だけ読み続け、終端イベントが二重に
// 投影された場合でも観測できるようにする（R1-2）。SseObserver と waitUntil は自由識別子なので、
// 振る舞いテストではスタブを差し込める。
// 【補足】SSE（Server-Sent Events）は HTTP 応答を開いたままサーバーからイベントを逐次送る仕組み。
async function readPublicSse(
  storeUrl: string,
  sessionId: string,
  options: {
    tenantId: string;
    after?: number;
    lastEventId?: string;
    until: (events: PublicEvent[]) => boolean;
    timeoutMs: number;
    drainMs?: number;
  },
): Promise<B2SseCapture> {
  const observer = new SseObserver({
    surface: 'public',
    sessionId,
    storeUrl,
    tenantId: options.tenantId,
    timeoutMs: options.timeoutMs,
  });
  b2SseObservers.add(observer);
  const snapshot = (): PublicEvent[] =>
    observer.frames.map((frame) => frame.data as unknown as PublicEvent);
  const fail = (): void => {
    if (observer.failure)
      throw new Error(`B2 live SSE failed: ${String(observer.failure)}`);
  };
  try {
    await observer.start(
      options.lastEventId !== undefined
        ? Number(options.lastEventId)
        : options.after,
    );
    await waitUntil(
      'B2 SSE capture progress',
      () => {
        fail();
        return options.until(snapshot());
      },
      options.timeoutMs,
    );
    const drainMs = options.drainMs ?? 2_000;
    const drainEnd = Date.now() + drainMs;
    await waitUntil(
      'B2 SSE capture drain',
      () => {
        fail();
        return Date.now() >= drainEnd;
      },
      drainMs + 1_000,
    );
    fail();
    const events = snapshot();
    return { events, lastId: String(observer.frames.at(-1)?.id ?? '') };
  } catch (error) {
    if (observer.failure)
      throw new Error(`B2 live SSE failed: ${String(observer.failure)}`);
    if (observer.controller.signal.aborted)
      throw new Error(
        `B2 live SSE aborted (budget or teardown): ${String(error)}`,
      );
    throw new Error(`B2 live SSE capture incomplete: ${String(error)}`);
  } finally {
    observer.controller.abort();
    await observer.task?.catch(() => undefined);
    b2SseObservers.delete(observer);
  }
}

// B2: the stream-view audit, lifted out of the arm's try block so behavioural
// tests execute it (R1-6). The live capture holds the dead generations'
// original identities; reload/replay hold the blanked prefixes and the
// surviving answer. item_id is the Turn's ONE assistant item (stable across
// the repair); the content Part is the stream identity — a delta continues the
// previous Part only while that delta keeps its identity, so every retraction
// must force a new Part (pairwise distinct Parts; every group must actually
// carry the assistant item, R1-3; the replay compares Parts too, R1-4).
//
// 日本語
// B2: ストリームビューの監査。振る舞いテストから実行できるよう、シナリオの try ブロックから
// 関数として切り出してある（R1-6）。ライブ記録は死んだ世代の元の識別子を持ち、reload/replay は
// 空白化された接頭辞と生き残った回答を持つ。item_id はターン内で唯一の assistant アイテム
// （修復をまたいで不変）で、content Part がストリームの識別子 — delta が前の Part の続きと
// みなされるのはその delta が同じ識別子を保っている間だけなので、撤回のたびに新しい Part を
// 強制しなければならない（Part は互いにすべて異なること。各グループは実際に assistant アイテムを
// 持つこと（R1-3）。replay でも Part を比較する（R1-4））。
// 【補足】背景: Harness がストリーミング途中でクラッシュすると、途中まで送った部分テキスト
// （partials）は「撤回」され、次の世代が回答を最初から生成し直す。クライアントは
// stream.reconciled を見て表示を作り直す。この関数はライブ / 再読み込み / 再生の 3 視点で
// その結果が一貫しているかを検証する。
function assertB2StreamViews(input: {
  live: PublicEvent[];
  reload: PublicEvent[];
  replay: PublicEvent[];
  partials: string[];
  answer: string;
  firstPrefixSequence: number;
  secondPrefixSequence: number;
  originalTurnId?: string;
}): {
  livePartial1: ReturnType<typeof b2DeltaIdentity>;
  livePartial2: ReturnType<typeof b2DeltaIdentity>;
  liveAnswer: ReturnType<typeof b2DeltaIdentity>;
  reloadAnswer: ReturnType<typeof b2DeltaIdentity>;
  replayAnswer: ReturnType<typeof b2DeltaIdentity>;
} {
  // The public stream.reconciled frame carries no payload: a client seeing one
  // reloads. The converged view is the deltas after the LAST retraction.
  // 公開の stream.reconciled フレームはペイロードを持たない。クライアントはこれを見たら
  // 再読み込みする。収束後のビューは「最後の撤回より後の delta」を連結したもの。
  const converged = (events: PublicEvent[]): string => {
    const reconciled = events.filter(
      (event) => event.type === 'stream.reconciled',
    );
    const last = reconciled.length
      ? Math.max(...reconciled.map((event) => event.sequence))
      : 0;
    return events
      .filter(
        (event) =>
          event.type === 'item.output_text.delta' && event.sequence > last,
      )
      .map(eventText)
      .join('');
  };
  const terminalsOf = (events: PublicEvent[]): PublicEvent[] =>
    events.filter(
      (event) =>
        event.terminal &&
        (input.originalTurnId === undefined ||
          event.turn_id === input.originalTurnId),
    );
  const livePartial1 = b2DeltaIdentity(input.live, input.partials[0]);
  const livePartial2 = b2DeltaIdentity(input.live, input.partials[1]);
  const liveAnswer = b2DeltaIdentity(input.live, input.answer);
  const liveTerminals = terminalsOf(input.live);
  const liveRetractions = input.live.filter(
    (event) => event.type === 'stream.reconciled',
  );
  if (
    converged(input.live) !== input.answer ||
    liveTerminals.length !== 1 ||
    liveTerminals[0].type !== 'turn.completed' ||
    livePartial1.sequences.length === 0 ||
    livePartial2.sequences.length === 0 ||
    liveAnswer.sequences.length === 0 ||
    liveRetractions.length < 2 ||
    !reconciledBetween(
      input.live,
      Math.min(...livePartial1.sequences),
      Math.min(...livePartial2.sequences),
    ) ||
    !reconciledBetween(
      input.live,
      Math.min(...livePartial2.sequences),
      Math.min(...liveAnswer.sequences),
    )
  )
    throw new Error(
      `B2 live SSE: text=${JSON.stringify(converged(input.live))} terminals=${liveTerminals.length} partial1=${livePartial1.sequences.length} partial2=${livePartial2.sequences.length} answer=${liveAnswer.sequences.length} retractions=${liveRetractions.length} frames=${input.live.length}`,
    );
  const reloadAnswer = b2DeltaIdentity(input.reload, input.answer);
  // F5: the live answer's identity is load-bearing — the persisted views being
  // correct does not excuse a live stream that delivers the surviving answer
  // under a dead Part, no identity, or a foreign item.
  // F5: ライブの回答の識別子は検証上不可欠 — 永続化されたビューが正しくても、ライブストリームが
  // 生き残った回答を死んだ Part の下で配信したり、識別子なしや別アイテムで配信したりすることは許されない。
  if (liveAnswer.itemIds.length === 0 || liveAnswer.partIds.length === 0)
    throw new Error(
      `B2 live SSE: the live answer carries no identity: ${JSON.stringify(liveAnswer)}`,
    );
  if (
    liveAnswer.itemIds.join(',') !== reloadAnswer.itemIds.join(',') ||
    liveAnswer.partIds.join(',') !== reloadAnswer.partIds.join(',')
  )
    throw new Error(
      `B2 live SSE: the live answer identity differs from reload: live=${JSON.stringify(liveAnswer)} reload=${JSON.stringify(reloadAnswer)}`,
    );
  const groups = [livePartial1, livePartial2, reloadAnswer];
  const itemIds = new Set(groups.flatMap((group) => group.itemIds));
  if (
    groups.some(
      (group) => group.partIds.length === 0 || group.itemIds.length === 0,
    ) ||
    itemIds.size !== 1
  )
    throw new Error(
      `B2 stream identities: expected one shared assistant item and a Part per generation: ${JSON.stringify(groups)}`,
    );
  for (let i = 0; i < groups.length; i += 1) {
    for (let j = i + 1; j < groups.length; j += 1) {
      if (groups[i].partIds.some((id) => groups[j].partIds.includes(id)))
        throw new Error(
          `B2 stream identities: generations ${i + 1} and ${j + 1} share a content Part (retraction did not break the continuation): ${JSON.stringify(groups)}`,
        );
    }
  }
  const blanked = (events: PublicEvent[], sequence: number): boolean => {
    const delta = events.find((event) => event.sequence === sequence);
    return (
      !!delta &&
      delta.type === 'item.output_text.delta' &&
      eventText(delta) === '' &&
      delta.item_id == null &&
      delta.content_part_id == null
    );
  };
  if (
    !blanked(input.reload, input.firstPrefixSequence) ||
    !blanked(input.reload, input.secondPrefixSequence)
  )
    throw new Error(
      `B2 stream identities: retracted prefixes not blanked in reload at ${input.firstPrefixSequence}/${input.secondPrefixSequence}`,
    );
  const replayAnswer = b2DeltaIdentity(input.replay, input.answer);
  const replayTerminals = terminalsOf(input.replay);
  if (
    converged(input.replay) !== input.answer ||
    replayTerminals.length !== 1 ||
    // F6: a reconnecting client shown a failure terminal while live/reload
    // show success is not a passing B2.
    // F6: ライブ/再読み込みでは成功なのに、再接続したクライアントに失敗の終端が見えるなら B2 は不合格。
    replayTerminals[0].type !== 'turn.completed' ||
    !blanked(input.replay, input.firstPrefixSequence) ||
    !blanked(input.replay, input.secondPrefixSequence) ||
    replayAnswer.itemIds.join(',') !== reloadAnswer.itemIds.join(',') ||
    replayAnswer.partIds.join(',') !== reloadAnswer.partIds.join(',')
  )
    throw new Error(
      `B2 replay view: text=${JSON.stringify(converged(input.replay))} terminals=${replayTerminals.length} answerIds=${replayAnswer.itemIds.join(',')} answerParts=${replayAnswer.partIds.join(',')} reloadIds=${reloadAnswer.itemIds.join(',')} reloadParts=${reloadAnswer.partIds.join(',')} frames=${input.replay.length}`,
    );
  return { livePartial1, livePartial2, liveAnswer, reloadAnswer, replayAnswer };
}

// 【補足】公開イベント列について、終端イベントが turn.completed の 1 件だけで、テキスト delta を
// 連結した結果が期待する回答と完全一致することを検証する（長い回答が欠けずに届いたかの確認）。
function assertPublicAnswer(events: PublicEvent[], expected: string): void {
  const terminal = events.filter((event) => event.terminal);
  const text = events
    .filter((event) => event.type === 'item.output_text.delta')
    .map(eventText)
    .join('');
  if (
    terminal.length !== 1 ||
    terminal[0].type !== 'turn.completed' ||
    text !== expected
  ) {
    throw new Error(
      `Long-answer integrity failed: terminal=${terminal.map((event) => event.type)} expectedChars=${expected.length} actualChars=${text.length}`,
    );
  }
}

// 【補足】SQL の文字列リテラルを作る（' を '' にエスケープして ' で囲む）。runMysql は
// プレースホルダーを使えないため、SQL インジェクション的な崩れを防ぐ最低限の処理。
function sqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

// Mirrors ManagedIdentityRef.encode (v1|arity|len:percent-encoded-component)
// so probes can match the canonical owner_ref the server writes. Unreserved
// octets pass through; everything else percent-encodes with uppercase hex.
// サーバー側 ManagedIdentityRef.encode（v1|要素数|バイト長:パーセントエンコードした要素）を写したもの。
// これにより検証クエリが、サーバーの書き込む正準形の owner_ref と照合できる。非予約文字
// （英数字と . _ ~ : -）はそのまま通し、それ以外は大文字 16 進でパーセントエンコードする。
// 【補足】例: identityRef('t', 'a b') → 'v1|2|1:t|3:a%20b'
function identityRef(...components: string[]): string {
  const hex = '0123456789ABCDEF';
  const unreserved = (b: number) =>
    (b >= 0x61 && b <= 0x7a) ||
    (b >= 0x41 && b <= 0x5a) ||
    (b >= 0x30 && b <= 0x39) ||
    b === 0x2e ||
    b === 0x5f ||
    b === 0x7e ||
    b === 0x3a ||
    b === 0x2d;
  let encoded = `v1|${components.length}|`;
  components.forEach((component, index) => {
    if (index > 0) encoded += '|';
    const bytes = Buffer.from(component, 'utf8');
    encoded += `${bytes.length}:`;
    for (const b of bytes) {
      encoded += unreserved(b)
        ? String.fromCharCode(b)
        : `%${hex[b >> 4]}${hex[b & 0x0f]}`;
    }
  });
  return encoded;
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  if (!response.ok) {
    throw new Error(`${response.status} ${await response.text()}`);
  }
  return (await response.json()) as T;
}

// 【補足】以下は Spring の公開 API（/v1/agents/sessions/...）が返す JSON の型（必要な項目のみ）。
// PublicEvent は 1 件のセッションイベント。sequence は単調増加の通し番号、terminal はターン終了を
// 示すイベント（turn.completed / turn.failed 等）かどうか。
interface PublicSession {
  id: string;
  last_event_id: number;
  status: string;
}

interface PublicEvent {
  sequence: number;
  terminal: boolean;
  type: string;
  turn_id?: string | null;
  item_id?: string | null;
  content_part_id?: string | null;
  data?: unknown;
}

function eventText(event: PublicEvent): string {
  const data = event.data;
  if (
    typeof data === 'object' &&
    data !== null &&
    'text' in data &&
    typeof data.text === 'string'
  ) {
    return data.text;
  }
  return '';
}

interface PublicList<T> {
  data: T[];
}

// What a reader of the public feed sees right now: retracted prefixes are
// gone from this view, so it is the reload witness the recovery arms compare
// against (the live SSE view is not read).
// 公開フィードの読み手が「今」見るもの: 撤回された接頭辞はこのビューから消えているので、
// 回復系シナリオが比較に使う「再読み込み時の証拠（reload witness）」になる（ライブ SSE は読まない）。
async function publicTranscript(
  springUrl: string,
  tenant: string,
  sessionId: string,
): Promise<{ events: PublicEvent[]; text: string; terminals: PublicEvent[] }> {
  const page = await fetchJson<PublicList<PublicEvent>>(
    `${springUrl}/v1/agents/sessions/${sessionId}/events?after=0&limit=100`,
    { headers: tenantHeaders(tenant) },
  );
  return {
    events: page.data,
    text: page.data
      .filter((event) => event.type === 'item.output_text.delta')
      .map(eventText)
      .join(''),
    terminals: page.data.filter((event) => event.terminal),
  };
}

function deltaSequences(events: PublicEvent[], text: string): number[] {
  const sequences = textDeltas(events, text).map((event) => event.sequence);
  // An empty list would turn Math.min into Infinity and every "before"
  // check into a vacuous pass.
  // 空のリストだと Math.min が Infinity になり、「〜より前か」の検査がすべて空虚に合格してしまう。
  if (sequences.length === 0) {
    throw new Error(`No public text delta carries ${JSON.stringify(text)}`);
  }
  return sequences;
}

// A retraction blanks the dead owner's deltas in place and then appends
// stream.reconciled, so "retracted before the new text" is an ordering of
// sequences, not something a poll can catch in time.
// 撤回は、死んだ所有者の delta をその場で空白化してから stream.reconciled を末尾に追加する。
// したがって「新しいテキストより前に撤回された」は sequence の順序関係で判定するものであり、
// ポーリングでタイミングよく捉えられるものではない。
function reconciledBetween(
  events: PublicEvent[],
  after: number,
  before: number,
): boolean {
  return events.some(
    (event) =>
      event.type === 'stream.reconciled' &&
      event.sequence > after &&
      event.sequence < before,
  );
}

// 【補足】公開 API 呼び出しに付けるヘッダー。テナント ID と、E2E 用に信頼済みとして扱われる
// アクター（呼び出し主体）ヘッダーを付けて認可を通す。
function tenantHeaders(tenant: string): Record<string, string> {
  return {
    'x-qwen-tenant-id': tenant,
    [trustedActorHeader]: trustedActor,
  };
}

// 【補足】公開イベント API を after カーソル付きでポーリングし、終端イベントが現れるまで待つ。
// 受け取ったイベントをすべて蓄積して返し、lastSequence は次回の after に使える。
async function waitForTerminal(
  springUrl: string,
  tenant: string,
  sessionId: string,
  after: number,
  child: Child | Child[],
  timeoutMs = 120_000,
): Promise<{ events: PublicEvent[]; lastSequence: number }> {
  const events: PublicEvent[] = [];
  let cursor = after;
  await waitUntil(
    'Managed Turn terminal event',
    async () => {
      const page = await fetchJson<PublicList<PublicEvent>>(
        `${springUrl}/v1/agents/sessions/${sessionId}/events?after=${cursor}&limit=100`,
        { headers: tenantHeaders(tenant) },
      );
      for (const event of page.data) {
        events.push(event);
        cursor = Math.max(cursor, event.sequence);
      }
      return page.data.some((event) => event.terminal);
    },
    timeoutMs,
    child,
  );
  return { events, lastSequence: cursor };
}

// Attests the admission replace path bidirectionally. The caller loop import's
// marker must be gone (the server replaced it with the profile variant), and a
// separate probe skill's marker must remain (caller skills reached admission and
// were published). The loop marker's absence alone has two causes — the replace
// path ran, or caller skills never arrived — so the preserved probe disambiguates.
// Kept a top-level pure declaration so the meta-test can extract and execute it.
//
// 日本語
// 受付（admission）時の置換処理を双方向から証明する。呼び出し側の /loop インポートのマーカーは
// 消えていなければならず（サーバーがプロファイル版に置き換えた）、別の検証用スキルのマーカーは
// 残っていなければならない（呼び出し側のスキルが受付まで届き、公開された）。loop マーカーが
// 無いことだけでは原因が 2 通り（置換処理が走った / 呼び出し側スキルがそもそも届かなかった）
// あり得るので、残っている検証用マーカーで区別する。メタテストが抽出して実行できるよう、
// トップレベルの純粋関数として置いている。
function assertCallerImportReplaced(
  messages: unknown,
  removedMarker: string,
  preservedMarker: string,
): void {
  const text = JSON.stringify(messages);
  if (text.includes(removedMarker)) {
    throw new Error(
      `Caller loop import survived admission; the replace path did not run. firstRound=${text.slice(0, 1500)}`,
    );
  }
  if (!text.includes(preservedMarker)) {
    throw new Error(
      `Caller skills never reached admission; the probe skill marker is absent. firstRound=${text.slice(0, 1500)}`,
    );
  }
}

const loopFirePrompt = 'LOOP-FIRE-PROMPT check the deploy';
const loopFireWakeResponse = 'LOOP_FIRE_OBSERVED';

// Attests a scheduled fire bidirectionally: the ledger must record an
// occurrence the scanner fired (trigger scheduled, outcome fired — a manual
// run or a skipped slot must not pass), and the model round that ran must
// carry that same occurrence's framing: its key verbatim, the minted
// Automation ID and the scheduled trigger. A fired row alone could ride a
// turn the model never saw; a framed round alone could be a client prompt in
// disguise. Kept a top-level pure declaration so the meta-test can extract
// and execute it.
//
// 日本語
// スケジュール実行（scheduled fire）を双方向から証明する: 台帳（ledger）には、スキャナーが発火させた
// 発生（occurrence）が記録されていなければならず（trigger が scheduled、outcome が fired —
// 手動実行やスキップされた枠では不合格）、実際に走ったモデルラウンドはその同じ発生の枠組みを
// 含んでいなければならない: その occurrence key そのもの、払い出された Automation ID、
// scheduled トリガー。fired 行だけでは、モデルが見ていないターンに便乗している可能性があり、
// 枠組み付きラウンドだけでは、クライアントのプロンプトが偽装している可能性がある。
// メタテストが抽出して実行できるよう、トップレベルの純粋関数として置いている。
function assertScheduledFireWitness(
  runs: unknown,
  wakeText: string,
  scheduleId: string,
): { occurrenceKey: string } {
  const rows = (Array.isArray(runs) ? runs : []) as {
    trigger?: string;
    outcome?: string;
    occurrence_key?: string;
  }[];
  const fired = rows.find(
    (row) => row.trigger === 'scheduled' && row.outcome === 'fired',
  );
  if (!fired) {
    throw new Error(
      `No scheduled occurrence settled fired; the scanner never fired the schedule. runs=${JSON.stringify(rows).slice(0, 1500)}`,
    );
  }
  const occurrenceKey = fired.occurrence_key;
  if (typeof occurrenceKey !== 'string' || !wakeText.includes(occurrenceKey)) {
    throw new Error(
      `The wake round does not name the fired occurrence; ledger and model round are not the same fire. occurrenceKey=${JSON.stringify(occurrenceKey)} wakeText=${wakeText.slice(0, 1500)}`,
    );
  }
  if (
    !wakeText.includes(`Automation ID: ${scheduleId}`) ||
    !wakeText.includes('Trigger: scheduled')
  ) {
    throw new Error(
      `The wake round lacks the scheduled framing for ${scheduleId}; it is not the fire's turn. wakeText=${wakeText.slice(0, 1500)}`,
    );
  }
  return { occurrenceKey };
}

// The text a message carries, whether the wire spelled it as a string or as
// an array of content parts.
// メッセージが持つテキスト。通信上で文字列として表現されていても、content part の配列として
// 表現されていても取り出せる（OpenAI 互換 API ではどちらの形もあり得る）。
function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      const text = (part as { text?: unknown }).text;
      return typeof text === 'string' ? text : '';
    })
    .join('');
}

// The client input for a model round: the newest user message that is not an
// injected context block. The runtime appends its effective-permission
// snapshot as a trailing user message, so "the last user message" is no longer
// the client's turn — reading that made every /loop branch fall through to the
// fake's default and no cron tool but create was ever driven. Kept a top-level
// pure declaration so the meta-test can execute it against hostile histories.
//
// 日本語
// モデルラウンドに対するクライアントの入力: 注入されたコンテキストブロックではない、最新の
// user メッセージ。Runtime は有効な権限のスナップショットを末尾の user メッセージとして追加するので、
// 「最後の user メッセージ」はもはやクライアントのターンではない — それを読んでいたせいで、
// /loop の分岐がすべて偽 LLM の既定応答に落ち、create 以外の cron ツールが一度も駆動されなかった。
// メタテストが悪意ある履歴に対して実行できるよう、トップレベルの純粋関数として置いている。
// 【補足】<system-reminder> ... </system-reminder> で丸ごと囲まれたメッセージを注入ブロックとみなして飛ばす。
function latestClientUserText(messages: unknown): string {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const message = list[i] as { role?: string; content?: unknown };
    if (message.role !== 'user') continue;
    const text = messageText(message.content);
    const trimmed = text.trim();
    if (trimmed === '') continue;
    if (
      trimmed.startsWith(SYSTEM_REMINDER_OPEN) &&
      trimmed.endsWith(SYSTEM_REMINDER_CLOSE)
    ) {
      continue;
    }
    return text;
  }
  return '';
}

// The classifier side-query answer for a respond_in_schema tool's properties,
// or undefined when the schema is not the block schema. Other structured side
// queries (title, tool-use summary, next speaker) also emit respond_in_schema;
// answering them with a block allow is schema-invalid and would silently
// mis-answer a real feature, so a non-block schema must yield undefined — never
// a fallback allow. Kept a top-level pure declaration so the meta-test can
// execute it against both block and non-block schemas (an additive fallback
// that re-creates the mis-answer reddens the non-block direction).
//
// 日本語
// respond_in_schema ツールの properties に対する、分類器（classifier）サイドクエリへの回答。
// スキーマがブロック判定用スキーマでなければ undefined を返す。他の構造化サイドクエリ
// （タイトル生成、ツール使用要約、次の話者判定）も respond_in_schema を使うため、それらに
// ブロック許可の回答を返すとスキーマ違反になり、本物の機能に黙って誤回答してしまう。
// よってブロック以外のスキーマには必ず undefined を返し、許可のフォールバックは返さない。
// メタテストがブロック/非ブロック両方のスキーマで実行できるよう、トップレベルの純粋関数として
// 置いている（誤回答を再現するような追加フォールバックを入れると、非ブロック側のテストが赤くなる）。
// 【補足】分類器: ツール実行を自動でブロックすべきかを LLM に問い合わせる仕組み（auto モード等）。
function classifierBlockAnswer(
  blockProperties: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (blockProperties === undefined || !('shouldBlock' in blockProperties)) {
    return undefined;
  }
  // Answer with the stage's own schema exactly: stage 1 permits only
  // shouldBlock (additionalProperties is false), stage 2 adds thinking/reason.
  // そのステージ自身のスキーマに厳密に合わせて答える: ステージ 1 は shouldBlock のみを許す
  // （additionalProperties が false）、ステージ 2 は thinking/reason が加わる。
  const answer: Record<string, unknown> = { shouldBlock: false };
  if ('thinking' in blockProperties) answer['thinking'] = '';
  if ('reason' in blockProperties) answer['reason'] = '';
  return answer;
}

// The whole classifier side-query decision for one arm: the schema lookup, the
// narrowing, the gate and the answer site. Returns the fake response for a
// block-schema side query, or undefined when the request is not one — the
// caller then falls through to the rest of the fake. Both arms delegate here
// with their own call id, so a fix cannot reach one arm and miss the other.
// Kept a top-level pure declaration so the meta-test executes the decision
// itself against hostile bodies rather than inventorying its shape: an additive
// fallback, a fabricated schema, a dropped gate or a wrong call id each redden
// a direction there, and no spelling of the same value can evade it.
//
// 日本語
// 1 つのシナリオにおける分類器サイドクエリの判断全体: スキーマの検索、型の絞り込み、ゲート、
// 回答の生成。ブロック判定スキーマのサイドクエリなら偽の応答を返し、そうでなければ undefined を
// 返す — その場合呼び出し側は偽 LLM の残りの処理へ進む。両シナリオがそれぞれの call id で
// ここに委譲するので、修正が片方にだけ届いてもう片方に漏れることがない。メタテストが形を
// 棚卸しするのではなく、悪意ある本文に対して判断そのものを実行できるよう、トップレベルの純粋関数
// として置いている: 追加フォールバック、捏造したスキーマ、ゲートの欠落、誤った call id の
// いずれもどこかの方向でテストが赤くなり、同じ値を別の書き方にしても回避できない。
function loopClassifierResponse(
  body: Record<string, unknown>,
  callId: string,
): { toolCalls: ReturnType<typeof fakeToolCall>[] } | undefined {
  const tools = Array.isArray(body['tools']) ? body['tools'] : [];
  const schemaTool = tools.find(
    (tool) =>
      (tool as { function?: { name?: string } } | null | undefined)?.function
        ?.name === 'respond_in_schema',
  ) as
    | {
        function?: {
          parameters?: { properties?: Record<string, unknown> };
        };
      }
    | undefined;
  // The body is parsed JSON arriving over HTTP, so a malformed entry falls
  // through instead of throwing: a null element would otherwise lose the allow
  // for a block schema behind it, and a non-object `properties` would throw in
  // the narrowing's `in` check.
  // 本文は HTTP で届いた JSON を解析したものなので、不正な要素があっても例外にせず素通りさせる:
  // null 要素があると、その後ろにあるブロックスキーマに対する許可が失われかねず、
  // オブジェクトでない `properties` は絞り込みの `in` 演算子で例外を投げてしまう。
  const properties = schemaTool?.function?.parameters?.properties;
  const blockAnswer = classifierBlockAnswer(
    typeof properties === 'object' && properties !== null
      ? properties
      : undefined,
  );
  if (blockAnswer === undefined) return undefined;
  return {
    toolCalls: [fakeToolCall('respond_in_schema', blockAnswer, callId)],
  };
}

// The minted schedule id printed by the create tool result, matched by
// structured call id (not a substring of the delete fixture's own argument),
// or undefined when no matching result exists. Returning undefined — never an
// invented id — keeps the fixture failing loud with `?? 'missing-schedule-id'`
// instead of retiring a schedule the store never minted. Kept a top-level pure
// declaration so the meta-test can execute it against hostile histories.
//
// 日本語
// create ツールの結果に出力された、払い出し済みのスケジュール ID を返す。照合は構造化された
// call id で行い（delete 用フィクスチャ自身の引数の部分文字列ではない）、該当する結果が無ければ
// undefined を返す。ID を捏造せず undefined を返すことで、フィクスチャは `?? 'missing-schedule-id'`
// で派手に失敗し、ストアが払い出していないスケジュールを削除してしまうことがない。
// メタテストが悪意ある履歴に対して実行できるよう、トップレベルの純粋関数として置いている。
function mintedScheduleId(
  messages: unknown[],
  createCallId: string,
): string | undefined {
  const createResultText = messages
    .filter((message) => {
      const entry = message as { role?: string; tool_call_id?: string };
      return entry.role === 'tool' && entry.tool_call_id === createCallId;
    })
    .map((message) => JSON.stringify(message))
    .join('');
  return /asch_[0-9a-f]{32}/.exec(createResultText)?.[0];
}

// 【補足】ここから偽 LLM 用の「マーカー」と「期待応答」。偽 LLM はプロンプトに含まれるマーカー文字列を
// 見てどのシナリオのどの段階かを判断し、対応する固定応答を返す。検証側は期待応答が公開イベント・DB に
// 正しく現れるかを調べる。
const failoverFirstMarker = 'MANAGED_SESSION_FAILOVER_FIRST_TURN';
const failoverSecondMarker = 'MANAGED_SESSION_FAILOVER_SECOND_TURN';
const bigOutputSource = 'abcdefghijklmnopqrstu长😀'.repeat(
  bigOutput ? 8_000 : 0,
);
const failoverFirstResponse = bigOutput
  ? Array.from({ length: 48 }, (_, index) => {
      // Distinct prefixes keep the provider's cumulative-stream detection out
      // of this storage regression without changing its character/byte sizes.
      // 各チャンクに異なる接頭辞を付けて、プロバイダーの累積ストリーム検出がこのストレージ回帰
      // テストに干渉しないようにする（文字数・バイト数は変えない）。
      // 【補足】マルチバイト文字（漢字・絵文字）を混ぜた巨大応答で、チャンク分割保存が
      // 文字境界やバイト長を正しく扱えるかを検証する。
      return (
        String(index).padStart(4, '0') +
        bigOutputSource.slice(index * 4_000 + 4, (index + 1) * 4_000)
      );
    }).join('')
  : 'FIRST_TURN_DURABLY_COMMITTED';
const failoverSecondResponse = bigOutput
  ? 'CONTROL_ANSWER__'.repeat(500)
  : 'SECOND_TURN_RESTORED_CONTEXT';
const failoverMissingResponse = 'SECOND_TURN_CONTEXT_MISSING';
const inflightMarker = 'MANAGED_SESSION_INFLIGHT_FAILOVER';
const inflightResponse = 'INFLIGHT_TURN_RECOVERED';
const continuationMarker = 'MANAGED_SESSION_CONTINUATION_FAILOVER';
const continuationPartial = 'CONTINUATION_PARTIAL';
const continuationResponse = 'CONTINUATION_TURN_RECOVERED';
// 【補足】「保留（hold）」の仕組み: 外部から resolve できる Promise を作り、偽 LLM がそれを await
// することで、応答をストリーミング途中で止めておける。ランナーはその間に Harness をクラッシュ
// させ、所有者交代後に release*() を呼んで次の応答を流させる。
let acceptReplacementContinuation = false;
let releaseContinuationHold = () => {};
const continuationHold = new Promise<void>((resolve) => {
  releaseContinuationHold = resolve;
});
// after-result arms a fresh hold after the decision: the continuation hold
// above is already released by the time the approved call runs.
// after-result は決定の後に新しい保留を仕掛ける。上の continuation 用の保留は、承認された
// 呼び出しが実行される時点ではすでに解放されているため。
let approvalResultHold: Promise<void> | undefined;
let releaseApprovalResultHold = () => {};
const modelRoundMarker = 'MANAGED_SESSION_MODEL_ROUND_FAILOVER';
const modelRoundResponse = 'MODEL_ROUND_TURN_RECOVERED';
const modelRoundNextMarker = 'MANAGED_SESSION_MODEL_ROUND_NEXT_TURN';
const modelRoundNextResponse = 'MODEL_ROUND_NEXT_TURN_COMPLETED';
// One published, held prefix per owner generation that dies inside the first
// model round: two Harness-only replacements, or one frozen control plane.
// 最初のモデルラウンド中に死ぬ所有者の世代ごとに、公開されて保留される接頭辞を 1 つずつ用意する:
// Harness のみの交代なら 2 回、凍結コントロールプレーンなら 1 回。
const modelRoundPartials = frozenControlPlane
  ? ['MODEL_ROUND_PARTIAL_ONE']
  : ['MODEL_ROUND_PARTIAL_ONE', 'MODEL_ROUND_PARTIAL_TWO'];
const modelRoundHolds = modelRoundPartials.map(() => {
  let release = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
});
let modelRoundGeneration = 0;
// The runner advances the round only after the owner holding it is dead or
// frozen, so a reissue always lands on the next generation's response.
// ランナーは、ラウンドを保持している所有者が死ぬか凍結された後でのみラウンドを進める。
// そのため再発行されたリクエストは必ず次の世代用の応答に着地する。
function advanceModelRound(): void {
  modelRoundHolds[modelRoundGeneration]?.release();
  modelRoundGeneration += 1;
}

// 【補足】ここからシナリオ本体で使う可変状態。try の外で宣言しているのは、finally（後片付け）と
// その後の結果出力からも参照するため。`Awaited<ReturnType<typeof f>>` は「非同期関数 f が最終的に
// 返す値の型」を関数定義から導出する TypeScript の型演算（Java には直接の対応がない）。
let fake: Awaited<ReturnType<typeof startFakeOpenAIServer>> | undefined;
let heldStartProxy: HeldExecutionStartProxy | undefined;
let replacementBrokerProxy: HeldExecutionStartProxy | undefined;
let storeFaultProxy: StoreFaultProxy | undefined;
let failure: unknown;
let dumpPort: number | undefined;
// The success JSON, assembled inside the try and printed only after
// the post-finally throws, so an interrupt can never put a clean pass
// on stdout for a run the operator explicitly stopped.
// 成功時の JSON は try の中で組み立て、finally 後の throw 判定を通過してから出力する。
// こうすることで、操作者が明示的に止めた実行に対して、割り込み後に「合格」が stdout に出ることがない。
let resultJson: string | undefined;
let approvalResultJson: string | undefined;
// Snapshot before the relief Turn so the summary cannot report the relief's
// store/broker traffic as part of the original fault arm.
// 救済（relief）ターンの前にスナップショットを取り、救済ターンの Store/Broker 通信を
// 元の障害シナリオの一部として集計してしまわないようにする。
let originalFaultObservations: Record<string, number> | undefined;
let g3SummaryJson: string | undefined;
// The freeze arm's wake record reads as a pass line too, so it defers the
// same way and prints after the main result, as in the base's ordering.
// freeze シナリオの起床記録も合格行として読まれるので、同じように出力を遅延させ、
// 元の順序どおりメイン結果の後に出力する。
let fencedWriterJson: string | undefined;
// 【補足】シナリオ本体。概略:
// 1. 共有トークン・テナント名を決め、モードごとに偽 LLM サーバーの応答ロジックを登録
// 2. 空きポートを確保し、MySQL を初期化・起動、Spring（コントロールプレーン）を起動
// 3. Harness / Runtime を起動し、公開 API でセッションを作ってターン（プロンプト）を送る
// 4. モードに応じて子プロセスをクラッシュ/凍結/交代させ、回復後の状態を API と SQL で検証
// 5. 成功時は resultJson などに結果をためておき、finally 後に出力する
try {
  // 【補足】コンポーネント間認証用のランダムな共有秘密。Harness↔Spring、Broker↔Spring の
  // ベアラートークン、資格情報暗号化キーなどを毎回生成し、実行ごとに独立させる。
  const harnessToken = randomBytes(24).toString('base64url');
  const brokerToken = randomBytes(24).toString('base64url');
  const credentialKey = randomBytes(32).toString('base64');
  const capabilityDigest = `sha256:${randomBytes(32).toString('hex')}`;
  const tenant = continuationFailover
    ? 'managed-continuation-failover-e2e'
    : inflightFailover
      ? 'managed-inflight-failover-e2e'
      : bigOutput
        ? 'managed-big-output-e2e'
        : sessionFailover
          ? 'managed-session-failover-e2e'
          : frozenControlPlane
            ? 'managed-frozen-control-plane-e2e'
            : modelRoundFailover
              ? 'managed-model-round-failover-e2e'
              : loopSkill
                ? 'managed-loop-skill-e2e'
                : loopFire
                  ? 'managed-loop-fire-e2e'
                  : 'real-model-e2e';
  const springArguments = ['-jar', springJar];
  springArguments.push(
    `--qwen.managed-agent.runtime-broker.workspace-mounts[0].tenant-id=${tenant}`,
    `--qwen.managed-agent.runtime-broker.workspace-mounts[0].storage-id=${boundStorageId}`,
    `--qwen.managed-agent.runtime-broker.workspace-mounts[0].root=${workspaceMount}`,
  );

  // 【補足】フェイルオーバー系モードの偽 LLM。リクエストの messages を JSON 化した文字列に
  // どのマーカーが含まれるか、ツール結果（"role":"tool"）が何件あるかで分岐し、
  // 「ツール呼び出しを返す」「テキストを返す」「途中まで流して保留する」を決定的に切り替える。
  // 戻り値の主な形: { content } = 一括テキスト、{ toolCalls } = ツール呼び出し、
  // { contentChunks, holdAfterChunks, holdUntil } = 指定チャンク後に holdUntil の Promise まで停止。
  if (durableFailover) {
    fake = await startFakeOpenAIServer(({ body }) => {
      const messages = Array.isArray(body['messages']) ? body['messages'] : [];
      const serialized = JSON.stringify(messages);
      // Match the new current input before any marker from restored history.
      // 復元された履歴に含まれる古いマーカーより先に、新しい現在の入力（救済ターン）を照合する。
      if (serialized.includes(reliefMarker)) return { content: reliefResponse };
      if (modelRoundFailover && serialized.includes(modelRoundNextMarker)) {
        return { content: modelRoundNextResponse };
      }
      if (modelRoundFailover && serialized.includes(modelRoundMarker)) {
        const generation = modelRoundGeneration;
        const partial = modelRoundPartials[generation];
        return partial === undefined
          ? { content: modelRoundResponse }
          : {
              contentChunks: [partial],
              holdAfterChunks: 1,
              holdUntil: modelRoundHolds[generation].promise,
            };
      }

      if (continuationFailover && serialized.includes(continuationMarker)) {
        // B3: two earlier tool rounds, then a held post-tool round. The fake
        // model decides by the number of tool results already in the history:
        // 0 -> tool A (round 0), 1 -> tool B (round 1), >=2 -> the held final
        // answer (round 2). The crash lands on the round-2 request so recovery
        // must resume the saved round and cost ledger, not restart them.
        // B3: 先行する 2 回のツールラウンドの後に、保留されるツール後ラウンドが来る。偽モデルは
        // 履歴中のツール結果の件数で判断する: 0 → ツール A（ラウンド 0）、1 → ツール B（ラウンド 1）、
        // 2 以上 → 保留される最終回答（ラウンド 2）。クラッシュはラウンド 2 のリクエスト上で起きるので、
        // 回復処理は保存済みのラウンドとコスト台帳を再開しなければならず、やり直してはならない。
        if (approvalFault === 'after-earlier-tools') {
          const toolResultCount = (serialized.match(/"role":"tool"/g) ?? [])
            .length;
          // Non-zero usage makes the token ledger numerically observable (the
          // fake's default usage is all zeros). The earlier rounds outweigh the
          // final round so a zeroed restore totals less than the crash-boundary
          // ledger, not just the same sum re-counted.
          // 0 でない usage を返すことで、トークン台帳を数値として観測できるようにする（偽 LLM の
          // 既定 usage はすべて 0）。先行ラウンドの方を最終ラウンドより重くしておくので、ゼロに戻った
          // 復元は合計がクラッシュ境界の台帳より小さくなり、同じ合計を数え直しただけと区別できる。
          if (toolResultCount === 0) {
            return {
              toolCalls: [
                fakeToolCall(
                  'write_file',
                  {
                    file_path: inflightSideEffectName,
                    content: inflightSideEffectContent,
                  },
                  'call_managed_b3_first',
                ),
              ],
              usage: {
                prompt_tokens: 0,
                completion_tokens: 300,
                total_tokens: 300,
              },
            };
          }
          if (toolResultCount === 1) {
            return {
              toolCalls: [
                fakeToolCall(
                  'write_file',
                  {
                    file_path: b3SecondSideEffectName,
                    content: b3SecondSideEffectContent,
                  },
                  'call_managed_b3_second',
                ),
              ],
              usage: {
                prompt_tokens: 0,
                completion_tokens: 300,
                total_tokens: 300,
              },
            };
          }
          if (approvalResultHold) {
            return {
              contentChunks: [continuationPartial],
              holdAfterChunks: 1,
              holdUntil: approvalResultHold,
              usage: {
                prompt_tokens: 0,
                completion_tokens: 100,
                total_tokens: 100,
              },
            };
          }
          return {
            content: continuationResponse,
            usage: {
              prompt_tokens: 0,
              completion_tokens: 100,
              total_tokens: 100,
            },
          };
        }
        if (!serialized.includes('"role":"tool"')) {
          if (commandRewriteRecovery) {
            return {
              toolCalls: [
                fakeToolCall(
                  'skill',
                  { skill: 'a3-recovery:two-step' },
                  'call_managed_a3_command_rewrite',
                ),
              ],
            };
          }
          // A3: a two-call batch so the replacement can be crashed in the
          // approval gap between a decided sibling and a pending one.
          // A3: 2 つの呼び出しからなるバッチを返す。こうすると、決定済みの兄弟と保留中の兄弟の
          // 間にある承認の隙間で交代先をクラッシュさせられる。
          if (approvalFault === 'sibling-approval') {
            return {
              toolCalls: [
                fakeToolCall(
                  'write_file',
                  {
                    file_path: inflightSideEffectName,
                    content: inflightSideEffectContent,
                  },
                  'call_managed_continuation_failover',
                ),
                fakeToolCall(
                  'write_file',
                  {
                    file_path: siblingSideEffectName,
                    content: siblingSideEffectContent,
                  },
                  'call_managed_continuation_sibling',
                ),
              ],
            };
          }
          return {
            toolCalls: [
              fakeToolCall(
                'write_file',
                {
                  file_path: inflightSideEffectName,
                  content: inflightSideEffectContent,
                },
                'call_managed_continuation_failover',
              ),
            ],
          };
        }
        if (approvalRecovery) {
          if (approvalFault === 'after-result' && approvalResultHold) {
            // Publish a prefix and park the round so the crash lands after
            // the execution result commits but before the assistant output
            // commits; the reissue must reuse this exact saved request.
            // 接頭辞を公開してラウンドを停止させる。こうするとクラッシュは「実行結果のコミット後、
            // assistant 出力のコミット前」に落ちる。再発行はこの保存済みリクエストをそのまま再利用しなければならない。
            return {
              contentChunks: [continuationPartial],
              holdAfterChunks: 1,
              holdUntil: approvalResultHold,
            };
          }
          return { content: continuationResponse };
        }
        if (!acceptReplacementContinuation) {
          return {
            contentChunks: [continuationPartial],
            holdAfterChunks: 1,
            holdUntil: continuationHold,
          };
        }
        return { content: continuationResponse };
      }
      if (inflightFailover && serialized.includes(inflightMarker)) {
        if (!serialized.includes('"role":"tool"')) {
          return {
            toolCalls: [
              fakeToolCall(
                'write_file',
                {
                  file_path: inflightSideEffectName,
                  content: inflightSideEffectContent,
                },
                'call_managed_inflight_failover',
              ),
            ],
          };
        }
        return { content: inflightResponse };
      }
      if (serialized.includes(failoverSecondMarker)) {
        const restored =
          serialized.includes(failoverFirstMarker) &&
          serialized.includes(failoverFirstResponse);
        return {
          content: restored ? failoverSecondResponse : failoverMissingResponse,
        };
      }
      if (serialized.includes(failoverFirstMarker)) {
        return bigOutput
          ? {
              contentChunks: Array.from({ length: 48 }, (_, index) =>
                failoverFirstResponse.slice(index * 4_000, (index + 1) * 4_000),
              ),
            }
          : { content: failoverFirstResponse };
      }
      return { content: 'UNEXPECTED_FAILOVER_PROMPT' };
    });
  }
  if (loopSkill) {
    // The /loop skill model-turn arm: the client-initiated skill call loads the
    // committed loop body before the model's first round, then the model drives
    // the real cron tools. Branch on the latest user text (create/list/clear);
    // a cron tool's own call id in the history means it already executed, so the
    // round after it confirms. The skill tool result alone must not confirm.
    // /loop スキルのモデルターン系シナリオ: クライアントが起動したスキル呼び出しが、モデルの最初の
    // ラウンドより前にコミット済みの loop 本体を読み込み、その後モデルが本物の cron ツールを駆動する。
    // 最新の user テキスト（create/list/clear）で分岐する。履歴にその cron ツール自身の call id が
    // あれば実行済みなので、その次のラウンドで完了を伝える。スキルツールの結果だけでは完了としない。
    fake = await startFakeOpenAIServer(({ body }) => {
      // cron_create's admission classifies the call through a structured side
      // query delivered as a respond_in_schema synthetic tool. Answer that
      // query with an allow so cron_create is admitted; without this the
      // classifier reports unavailable and cron_create is denied unreviewed.
      // The whole decision — lookup, narrowing, gate, answer — lives in
      // loopClassifierResponse, which the meta-test executes against hostile
      // bodies. Only a block schema is answered; anything else falls through.
      // cron_create の受付は、respond_in_schema という合成ツールとして届く構造化サイドクエリで
      // 呼び出しを分類する。そのクエリに許可で答えて cron_create を受け付けさせる。これが無いと
      // 分類器は「利用不可」を報告し、cron_create は審査されないまま拒否される。判断全体
      // （検索・絞り込み・ゲート・回答）は loopClassifierResponse にあり、メタテストが悪意ある本文で
      // 実行する。ブロック判定スキーマにだけ答え、それ以外は素通りする。
      const classified = loopClassifierResponse(body, 'loop-classifier');
      if (classified !== undefined) return classified;
      if (body['stream'] !== true) return { content: 'fixture' };
      const messages = Array.isArray(body['messages']) ? body['messages'] : [];
      // Confirm only when this turn's own cron call has a tool result in the
      // history, matched by tool_call_id: a prior turn's result must not
      // confirm this turn, and the delete fixture's 'loop-cron-created'
      // argument prefixes the create id, so a substring match would lie.
      // The skill tool result alone never confirms.
      // このターン自身の cron 呼び出しに対するツール結果が履歴にある場合だけ完了とする（照合は
      // tool_call_id）。以前のターンの結果でこのターンを完了扱いしてはならない。また delete 用
      // フィクスチャの 'loop-cron-created' 引数は create の id を接頭辞に含むので、部分一致では
      // 誤判定する。スキルツールの結果だけでは決して完了としない。
      const hasToolResult = (callId: string) =>
        messages.some((message) => {
          const entry = message as { role?: string; tool_call_id?: string };
          return entry.role === 'tool' && entry.tool_call_id === callId;
        });
      const text = latestClientUserText(messages);
      // Each /loop turn drives one cron tool; only that tool's own call id in
      // the history means it executed (a prior turn's cron id must not confirm
      // this turn). The skill tool result alone never confirms.
      // /loop の各ターンは cron ツールを 1 つ駆動する。履歴にそのツール自身の call id があることだけが
      // 実行済みを意味する（以前のターンの cron id で完了扱いしてはならない）。スキル結果だけでは完了としない。
      if (/\/loop\s+list/.test(text)) {
        return hasToolResult('loop-cron-list')
          ? { content: 'LOOP_DONE' }
          : { toolCalls: [fakeToolCall('cron_list', {}, 'loop-cron-list')] };
      }
      if (/\/loop\s+clear/.test(text)) {
        if (hasToolResult('loop-cron-delete')) return { content: 'LOOP_DONE' };
        // The automation store mints the schedule id; reuse the one the
        // create result printed so the retire targets the live schedule
        // instead of a fabricated id the store answers 404 for.
        // スケジュール ID は自動化ストアが払い出す。create の結果に出力された ID を再利用して、
        // ストアが 404 を返すような捏造 ID ではなく、生きているスケジュールを削除対象にする。
        const createdId = mintedScheduleId(messages, 'loop-cron-create');
        return {
          toolCalls: [
            fakeToolCall(
              'cron_delete',
              { id: createdId ?? 'missing-schedule-id' },
              'loop-cron-delete',
            ),
          ],
        };
      }
      return hasToolResult('loop-cron-create')
        ? { content: 'LOOP_DONE' }
        : {
            toolCalls: [
              fakeToolCall(
                'cron_create',
                {
                  cron: '*/5 * * * *',
                  prompt: '/loop check the deploy',
                  recurring: true,
                  durable: true,
                },
                'loop-cron-create',
              ),
            ],
          };
    });
  }
  if (loopFire) {
    // The /loop scheduled-fire arm: the create turn drives cron_create at
    // the cron minimum cadence; the scanner then fires the next minute slot
    // on its own, and the wake pump drives a turn whose latest user text is
    // the automation framing. Answer that wake round with a terminal marker
    // and no tools; a /loop clear turn retires the minted schedule.
    // /loop のスケジュール発火シナリオ: create ターンが cron の最小間隔（1 分）で cron_create を駆動し、
    // その後スキャナーが自力で次の 1 分枠を発火させ、起床ポンプ（wake pump）が「最新の user テキストが
    // 自動化の枠組み文」であるターンを駆動する。その起床ラウンドにはツールなしで終端マーカーを返し、
    // /loop clear ターンで払い出されたスケジュールを削除する。
    fake = await startFakeOpenAIServer(({ body }) => {
      // Same block-schema match as the skill arm: cron_create's arm-time
      // review arrives as a respond_in_schema side query, and only the block
      // schema may be answered with an allow. One shared decision, this arm's
      // own call id.
      // スキル系シナリオと同じブロックスキーマ照合: cron_create の設定時審査は respond_in_schema
      // サイドクエリとして届き、許可で答えてよいのはブロックスキーマだけ。判断は共通で、
      // call id だけこのシナリオ専用のものを使う。
      const classified = loopClassifierResponse(body, 'loop-fire-classifier');
      if (classified !== undefined) return classified;
      if (body['stream'] !== true) return { content: 'fixture' };
      const messages = Array.isArray(body['messages']) ? body['messages'] : [];
      const hasToolResult = (callId: string) =>
        messages.some((message) => {
          const entry = message as { role?: string; tool_call_id?: string };
          return entry.role === 'tool' && entry.tool_call_id === callId;
        });
      const text = latestClientUserText(messages);
      // The wake round is the fire's own turn: its latest user text carries
      // the automation framing header, never a client /loop input. The
      // scheduled-trigger discrimination lives in the guard, not here, so a
      // relayed trigger drift reddens the guard while the turn still runs.
      // 起床ラウンドは発火そのもののターン: その最新 user テキストは自動化の枠組みヘッダーを持ち、
      // クライアントの /loop 入力ではない。scheduled トリガーかどうかの判別はここではなく検証側
      // （assertScheduledFireWitness）で行うので、中継されたトリガーがずれても、ターン自体は
      // 走ったまま検証側が赤くなる。
      if (text.includes('Scheduled automation:')) {
        return { content: loopFireWakeResponse };
      }
      if (/\/loop\s+clear/.test(text)) {
        if (hasToolResult('loop-fire-delete')) {
          return { content: 'LOOP_FIRE_DONE' };
        }
        const createdId = mintedScheduleId(messages, 'loop-fire-create');
        return {
          toolCalls: [
            fakeToolCall(
              'cron_delete',
              { id: createdId ?? 'missing-schedule-id' },
              'loop-fire-delete',
            ),
          ],
        };
      }
      return hasToolResult('loop-fire-create')
        ? { content: 'LOOP_FIRE_DONE' }
        : {
            toolCalls: [
              fakeToolCall(
                'cron_create',
                {
                  cron: '*/1 * * * *',
                  prompt: loopFirePrompt,
                  recurring: true,
                  durable: true,
                },
                'loop-fire-create',
              ),
            ],
          };
    });
  }
  const fakeBaseUrl = fake?.baseUrl;
  if ((durableFailover || loopSkill || loopFire) && fakeBaseUrl === undefined) {
    throw new Error('Fake model server did not start');
  }

  const mysqlPort = await freePort();
  dumpPort = mysqlPort;
  const springPort = await freePort();
  const springUrl = `http://127.0.0.1:${springPort}`;
  const harnessPort = await freePort();
  // C1/C2 replace the Harness's Session Store reply/write after the
  // payable checkpoint, so the store URL the control plane advertises
  // must point at this proxy from the first load onward. Other arms keep
  // the direct URL and an unchanged path.
  // C1/C2 は支払い可能チェックポイントの後に Harness の Session Store 応答/書き込みを差し替えるので、
  // コントロールプレーンが通知する Store の URL は、最初の読み込みからこのプロキシを指していなければ
  // ならない。他のシナリオは直接の URL と変更なしの経路を使う。
  if (
    approvalFault === 'terminal-reply-lost' ||
    approvalFault === 'terminal-write-failed'
  ) {
    storeFaultProxy = await startStoreFaultProxy(springUrl);
  }
  const sessionStoreUrl = storeFaultProxy?.baseUrl ?? springUrl;

  // 【補足】使い捨て MySQL の起動: --initialize-insecure で root パスワード無しのデータディレクトリを
  // 作り、その後 mysqld を子プロセスとして起動する（--no-defaults で開発者の my.cnf を無視）。
  const initialized = spawnSync(
    mysqld,
    [
      '--no-defaults',
      ...mysqldUserArguments,
      '--initialize-insecure',
      `--datadir=${mysqlData}`,
    ],
    { encoding: 'utf8' },
  );
  if (initialized.status !== 0) {
    throw new Error(`MySQL initialization failed: ${initialized.stderr}`);
  }
  const mysqlServer = start(
    mysqld,
    [
      '--no-defaults',
      ...mysqldUserArguments,
      `--datadir=${mysqlData}`,
      `--socket=${mysqlSocket}`,
      `--port=${mysqlPort}`,
      '--bind-address=127.0.0.1',
      '--mysqlx=0',
      `--pid-file=${path.join(temporary, 'mysql.pid')}`,
      `--log-error=${mysqlError}`,
    ],
    {},
    'MySQL',
  );
  await waitUntil(
    'MySQL',
    // spawnSync blocks the event loop, so the race deadline cannot fire
    // inside one iteration: the probe carries its own timeout.
    // spawnSync はイベントループを塞ぐので、1 回の反復の途中で race の期限は発火できない。
    // そのため確認コマンド（mysqladmin ping）自身がタイムアウトを持つ。
    () =>
      spawnSync(
        mysqladmin,
        [
          '--no-defaults',
          '--protocol=tcp',
          '--host=127.0.0.1',
          `--port=${mysqlPort}`,
          '--user=root',
          'ping',
        ],
        {
          stdio: 'ignore',
          env: mysqlClientEnv,
          timeout: 10_000,
        },
      ).status === 0,
    60_000,
    mysqlServer,
  );
  runMysql(
    mysqlPort,
    'CREATE DATABASE qwen_managed_agent CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci',
  );

  // 【補足】Spring（Managed Agent Server、Java）を起動する。設定はすべて環境変数で渡す:
  // DB 接続先、承認モード（--g3-verify 時は default = 承認が必要、それ以外は yolo = 自動承認）、
  // 承認タイムアウト、Harness の URL、各種機能フラグなど。起動後は /actuator/health が 200 に
  // なるまで待つ（Spring Boot Actuator のヘルスチェック）。
  const spring = start(
    java,
    springArguments,
    {
      env: {
        ...cleanEnvironment,
        HOME: runtimeHome,
        LANG: process.env['LANG'] ?? 'C',
        LC_ALL: process.env['LC_ALL'] ?? 'C',
        NO_PROXY: '127.0.0.1,localhost',
        QWEN_HOME: path.join(runtimeHome, '.qwen'),
        TMPDIR: temporary,
        no_proxy: '127.0.0.1,localhost',
        SERVER_PORT: String(springPort),
        SPRING_DATASOURCE_PASSWORD: '',
        SPRING_DATASOURCE_URL: `jdbc:mysql://127.0.0.1:${mysqlPort}/qwen_managed_agent?useSSL=false&allowPublicKeyRetrieval=true`,
        SPRING_DATASOURCE_USERNAME: 'root',
        QWEN_MANAGED_AGENT_APPROVAL_MODE: approvalRecovery ? 'default' : 'yolo',
        QWEN_MANAGED_AGENT_APPROVAL_TIMEOUT:
          verificationMode === 'expiry' ? '30s' : '5m',
        QWEN_MANAGED_AGENT_CAPABILITY_DIGEST: capabilityDigest,
        QWEN_MANAGED_AGENT_HARNESS_BASE_URL: `http://127.0.0.1:${harnessPort}`,
        QWEN_MANAGED_AGENT_HARNESS_ENABLED: 'true',
        QWEN_MANAGED_AGENT_HARNESS_REQUEST_TIMEOUT: '120s',
        QWEN_MANAGED_AGENT_HARNESS_TOKEN: harnessToken,
        // Trusted reboot recovery stays pinned off in every runner mode;
        // durable local process follows runtimeTakeover. Both pins keep each
        // mode's previously verified behavior and keep the runner starting
        // off Linux.
        // 信頼済みの再起動回復（trusted local reboot recovery）はすべてのモードで無効に固定し、
        // 永続ローカルプロセスは runtimeTakeover に従う。どちらの固定も、各モードで検証済みの
        // 従来の振る舞いを保ち、Linux 以外でもランナーが起動できるようにするため。
        QWEN_MANAGED_AGENT_RUNTIME_TRUSTED_LOCAL_REBOOT_RECOVERY: 'false',
        ...(registerStorage
          ? {
              QWEN_MANAGED_AGENT_RUNTIME_VERIFIED_WORKSPACE_RECOVERY_ENABLED:
                'true',
            }
          : {}),
        QWEN_MANAGED_AGENT_TRUSTED_ACTOR_HEADER: trustedActorHeader,
        QWEN_MANAGED_AGENT_WORKSPACE_FILES_ENABLED: 'true',
        ...(loopSkill || loopFire
          ? {
              QWEN_MANAGED_AGENT_DEFINITION_TOOL_PROFILES:
                'hosted-workspace-files/4',
            }
          : {}),
        // The fire arm waits for a real minute-boundary slot; a 1s scan
        // delay keeps the tick from adding its default 10s on top. The
        // cadence itself stays the cron minimum (D2: no clock shortcut).
        // 発火系シナリオは本物の分境界の枠を待つ。スキャン間隔を 1 秒にして、tick が既定の 10 秒を
        // 上乗せしないようにする。cron の間隔そのものは最小値のまま（D2: 時計の近道はしない）。
        ...(loopFire ? { QWEN_MANAGED_AGENT_AUTOMATION_SCAN_DELAY: '1s' } : {}),
        ...(commandRewriteRecovery
          ? commandRewriteSpringEnvironment(
              commandRewriteCgroupRoot!,
              commandRewriteExtensionArtifacts,
              commandRewriteExtensionCache,
            )
          : {}),
        ...(runtimeTakeover
          ? {
              QWEN_MANAGED_AGENT_RUNTIME_DURABLE_LOCAL_PROCESS:
                process.platform === 'linux' ? 'true' : 'false',
            }
          : {
              QWEN_MANAGED_AGENT_RUNTIME_DURABLE_LOCAL_PROCESS: 'false',
            }),
        ...(durableFailover
          ? {
              QWEN_MANAGED_AGENT_DISPATCH_LEASE_DURATION: '2s',
              QWEN_MANAGED_AGENT_DISPATCH_LEASE_RENEW_INTERVAL: '500ms',
              QWEN_MANAGED_AGENT_DISPATCH_SCAN_DELAY: '200ms',
              QWEN_MANAGED_AGENT_SESSION_STORE_BASE_URL: sessionStoreUrl,
              QWEN_MANAGED_AGENT_SESSION_STORE_ENABLED: 'true',
              QWEN_MANAGED_AGENT_SESSION_STORE_WRITER_LEASE_DURATION: '5s',
              QWEN_MANAGED_AGENT_WORKSPACE_ID: workspaceId,
              QWEN_MANAGED_AGENT_RUNTIME_BROKER_ENABLED: 'true',
              QWEN_MANAGED_AGENT_RUNTIME_BROKER_TOKEN: brokerToken,
              QWEN_MANAGED_AGENT_RUNTIME_CREDENTIAL_KEY: credentialKey,
              QWEN_MANAGED_AGENT_RUNTIME_CREDENTIAL_KEY_ID: 'e2e-local-v1',
              QWEN_MANAGED_AGENT_RUNTIME_STATE_DIRECTORY: runtimeState,
              QWEN_MANAGED_AGENT_RUNTIME_WORKER_ENTRY: cliBundle,
              QWEN_MANAGED_AGENT_NODE_EXECUTABLE: process.execPath,
              QWEN_MANAGED_AGENT_WORKSPACE_CWD: workspace,
            }
          : {
              QWEN_MANAGED_AGENT_RUNTIME_BROKER_ENABLED: 'true',
              QWEN_MANAGED_AGENT_RUNTIME_BROKER_TOKEN: brokerToken,
              QWEN_MANAGED_AGENT_RUNTIME_CREDENTIAL_KEY: credentialKey,
              QWEN_MANAGED_AGENT_RUNTIME_CREDENTIAL_KEY_ID: 'e2e-local-v1',
              QWEN_MANAGED_AGENT_RUNTIME_STATE_DIRECTORY: runtimeState,
              QWEN_MANAGED_AGENT_RUNTIME_WORKER_ENTRY: cliBundle,
              QWEN_MANAGED_AGENT_SESSION_STORE_BASE_URL: sessionStoreUrl,
              QWEN_MANAGED_AGENT_SESSION_STORE_ENABLED: 'true',
              QWEN_MANAGED_AGENT_SESSION_STORE_WRITER_LEASE_DURATION: '60s',
              QWEN_MANAGED_AGENT_WORKSPACE_ID: workspaceId,
              QWEN_MANAGED_AGENT_NODE_EXECUTABLE:
                runtimeDelayMs === 0 ? process.execPath : delayedNode,
              QWEN_MANAGED_AGENT_WORKSPACE_CWD: workspace,
            }),
      },
    },
    'Spring Managed Agent Server',
  );
  await waitUntil(
    'Spring Managed Agent Server',
    async () => {
      const response = await fetch(`${springUrl}/actuator/health`);
      return response.ok;
    },
    60_000,
    spring,
  );
  // 【補足】テスト用ワークスペースとそのアクセス権（e2e-actor を OPERATOR に）を DB に直接登録する。
  // 本来は管理操作で作るものを、E2E では SQL で用意して前提条件を素早く整える。
  runMysql(
    mysqlPort,
    `INSERT INTO qwen_managed_agent.ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id, display_name, config_ref, policy_ref, state) VALUES (${sqlString(tenant)}, ${sqlString(boundWorkspaceId)}, 1, ${sqlString(boundStorageId)}, 'E2E', 'managed-runtime-tools/1', 'preapproved-workspace-tools/1', 'ACTIVE')`,
  );
  runMysql(
    mysqlPort,
    `INSERT INTO qwen_managed_agent.ma_workspace_access (tenant_id, workspace_id, actor_id, role) VALUES (${sqlString(tenant)}, ${sqlString(boundWorkspaceId)}, ${sqlString(trustedActor)}, 'OPERATOR')`,
  );
  if (registerStorage) {
    // The new root's mtime must differ from its birth time; no Harness or tool can write it yet.
    // 新しいルートの mtime は作成時刻（birth time）と異なっていなければならない。まだ Harness や
    // ツールは書き込めないので、ここでサブディレクトリを作って消し、mtime を更新しておく。
    // 【補足】その後、jar 内の WorkspaceStorageRegistrationMain を別 JVM で実行して、
    // ストレージのネイティブ識別情報（Linux のみ）を DB に登録する。
    const touch = path.join(workspaceMount, '.storage-registration-touch');
    mkdirSync(touch);
    rmSync(touch, { recursive: true });
    const registration = spawnSync(
      java,
      [
        '-cp',
        springJar,
        '-Dloader.main=com.alibaba.qwen.code.managedagent.maintenance.WorkspaceStorageRegistrationMain',
        'org.springframework.boot.loader.launch.PropertiesLauncher',
        'register',
        tenant,
        boundStorageId,
        workspaceMount,
        randomUUID(),
        '--offline-confirmed',
      ],
      {
        encoding: 'utf8',
        timeout: 60_000,
        env: {
          ...cleanEnvironment,
          W1_JDBC_URL: `jdbc:mysql://127.0.0.1:${mysqlPort}/qwen_managed_agent?useSSL=false&allowPublicKeyRetrieval=true`,
          W1_JDBC_USER: 'root',
          W1_JDBC_PASSWORD: '',
        },
      },
    );
    if (registration.error || registration.status !== 0) {
      throw new Error(
        `Native storage registration failed: ${registration.stderr || registration.error?.message || registration.status}`,
      );
    }
  }
  const commandRewritePin = commandRewriteRecovery
    ? await publishPreparedCommandRewriteExtension(
        springUrl,
        tenant,
        await prepareCommandRewriteExtensionPackage(
          commandRewriteExtensionSource,
          commandRewriteExtensionDestination,
          commandRewriteHookLog,
        ),
      )
    : undefined;
  if (inflightFailover) {
    heldStartProxy = await startHeldExecutionStartProxy(springUrl);
  }

  // 【補足】Hosted Harness を起動する。実体は Qwen Code CLI のバンドル（dist/cli.js）を
  // `serve --profile hosted-harness` で HTTP サーバーとして動かしたもの。Spring はこの Harness に
  // ターンを依頼し、Harness は LLM（ここでは偽 OpenAI サーバー）と対話しながら、ツール実行を
  // Runtime Broker（Spring 内、または障害注入プロキシ経由）に委ねる。/health?deep=1 で準備完了を待つ。
  const harness = start(
    process.execPath,
    [
      cliBundle,
      'serve',
      '--profile',
      'hosted-harness',
      '--port',
      String(harnessPort),
      '--hostname',
      '127.0.0.1',
      '--require-auth',
      '--no-web',
      '--workspace',
      workspace,
      '--managed-runtime-broker-url',
      heldStartProxy?.baseUrl ?? springUrl,
      // Joined form: a base64url token can start with '-', which argv
      // would otherwise parse as another flag.
      // `=` で連結した形にする。base64url のトークンは '-' で始まることがあり、
      // 分けて渡すと argv の解析で別のフラグとみなされてしまうため。
      `--managed-runtime-broker-token=${brokerToken}`,
    ],
    {
      env: {
        ...cleanEnvironment,
        HOME: harnessHome,
        LANG: process.env['LANG'] ?? 'C',
        LC_ALL: process.env['LC_ALL'] ?? 'C',
        QWEN_HOME: path.join(harnessHome, '.qwen'),
        QWEN_CODE_TRUSTED_FOLDERS_PATH: trustedFolders,
        QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST: capabilityDigest,
        QWEN_SERVER_TOKEN: harnessToken,
        ...(durableFailover || loopSkill || loopFire
          ? {
              OPENAI_API_KEY: 'fake-key',
              OPENAI_BASE_URL: fakeBaseUrl,
              OPENAI_MODEL: 'fake-model',
              QWEN_MODEL: 'fake-model',
            }
          : {}),
        QWEN_RUNTIME_BROKER_TOKEN: brokerToken,
        QWEN_RUNTIME_BROKER_URL: heldStartProxy?.baseUrl ?? springUrl,
      },
    },
    hostedHarnessLabel,
  );
  await waitUntil(
    'Hosted Harness',
    async () => {
      const response = await fetch(
        `http://127.0.0.1:${harnessPort}/health?deep=1`,
        {
          headers: { authorization: `Bearer ${harnessToken}` },
        },
      );
      return response.ok;
    },
    60_000,
    harness,
  );

  if (loopSkill) {
    // The managed /loop skill model-turn arm. A creator-bearing definition
    // (files/4) makes the Java admission inject the committed cron loop sidecar
    // into the Session catalog. The Session-create body carries a caller `loop`
    // import whose body is the verbatim bundled reference, so admission's
    // replace path runs as in a real creation: the caller entry is removed and
    // its invocable flags move onto the variant. The import's description is a
    // marker the arm asserts is gone, attesting the replace path ran. The
    // client-initiated skill call loads the variant body before the model's
    // first round, and the scripted model drives the real cron tools
    // (create -> list -> clear). The model is fake, but the skill loading and
    // tool execution run through the full managed pipeline.
    //
    // 日本語
    // マネージドな /loop スキルのモデルターン系シナリオ。作成者情報を持つエージェント定義
    // （files/4）により、Java 側の受付処理が、コミット済みの cron 版 loop サイドカーをセッションの
    // カタログに注入する。セッション作成の本文には、同梱の参照本文そのままを本文に持つ呼び出し側の
    // `loop` インポートを載せるので、受付の置換処理が実際の作成時と同様に走る: 呼び出し側の項目は
    // 削除され、その invocable フラグはサーバー版（variant）へ移る。インポートの description は
    // マーカーで、それが消えていることを検証して置換処理が走ったことを証明する。クライアント起動の
    // スキル呼び出しはモデルの最初のラウンドより前に variant の本文を読み込み、台本どおりのモデルが
    // 本物の cron ツールを駆動する（create → list → clear）。モデルは偽物だが、スキルの読み込みと
    // ツール実行はマネージドのパイプライン全体を通る。
    const contractsDir = path.join(
      root,
      'packages/core/src/managed-runtime/contracts',
    );
    const readSidecar = (variant: string) =>
      JSON.parse(
        readFileSync(
          path.join(contractsDir, `managed-loop-skill-${variant}.json`),
          'utf8',
        ),
      ) as { description?: string; body: string };
    const bundledLoopImport = readSidecar('bundled-body');
    // The caller import's body is the verbatim bundled reference (the exact
    // bytes isBundledLoop matches, so admission takes the replace path). Its
    // description carries a marker instead of the bundled prose: the replace
    // path swaps in the server variant's own description, so the marker leaves
    // the catalog; a preserve branch would keep the caller entry and its
    // marker. A second, non-loop probe skill carries another marker the server
    // does not rewrite: its presence proves caller skills reached admission,
    // so the loop marker's absence attests the replace path ran rather than
    // caller skills never arriving. assertCallerImportReplaced checks both.
    //
    // 日本語
    // 呼び出し側インポートの本文は同梱の参照本文そのまま（isBundledLoop が一致判定する正確な
    // バイト列なので、受付は置換経路を通る）。description には同梱の説明文の代わりにマーカーを
    // 入れる: 置換経路はサーバー版自身の description に差し替えるのでマーカーはカタログから消え、
    // 保持（preserve）経路なら呼び出し側の項目とマーカーが残る。2 つ目の loop ではない検証用スキルは
    // サーバーが書き換えない別のマーカーを持つ: それが残っていれば呼び出し側スキルが受付に届いた
    // 証拠になり、loop マーカーの不在が「スキルが届かなかった」ではなく「置換経路が走った」ことを
    // 示す。両方を assertCallerImportReplaced で確認する。
    const callerImportMarker = 'CALLER-LOOP-IMPORT-MARKER';
    const callerProbeMarker = 'CALLER-PROBE-SKILL-MARKER';
    const definitionResponse = await fetch(`${springUrl}/v1/agents`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'idempotency-key': `loop-skill-definition-${Date.now()}`,
        ...tenantHeaders(tenant),
      },
      body: JSON.stringify({
        model: {},
        instructions: '',
        tools: [
          { type: 'hosted_profile', profile: 'hosted-workspace-files/4' },
        ],
        permission_policy: {},
      }),
    });
    if (definitionResponse.status !== 202) {
      throw new Error(
        `Loop skill definition create returned ${definitionResponse.status}: ${await definitionResponse.text()}`,
      );
    }
    const definition = (await definitionResponse.json()) as { id: string };
    const loopCreate = await fetch(`${springUrl}/v1/agents/sessions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'idempotency-key': `loop-skill-create-${Date.now()}`,
        ...tenantHeaders(tenant),
      },
      body: JSON.stringify({
        agent_id: definition.id,
        input: [{ type: 'text', text: '/loop 5m check the deploy' }],
        workspace: { workspace_id: boundWorkspaceId },
        skills: [
          {
            name: 'loop',
            description: callerImportMarker,
            body: bundledLoopImport.body,
            model_invocable: true,
            user_invocable: true,
          },
          {
            name: 'loopprobe',
            description: callerProbeMarker,
            body: 'Probe skill: attests caller skills reached admission.',
            model_invocable: true,
            user_invocable: true,
          },
        ],
        metadata: { title: 'Managed /loop skill model-turn E2E' },
      }),
    });
    if (loopCreate.status !== 202) {
      throw new Error(
        `Loop skill Session create returned ${loopCreate.status}: ${await loopCreate.text()}`,
      );
    }
    const loopSession = (await loopCreate.json()) as { id: string };
    const created = await waitForTerminal(
      springUrl,
      tenant,
      loopSession.id,
      0,
      harness,
      120_000,
    );
    const sendLoopInput = async (text: string, after: number) => {
      const response = await fetch(
        `${springUrl}/v1/agents/sessions/${loopSession.id}/events`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'idempotency-key': `loop-skill-${text.replace(/\W+/g, '-')}-${Date.now()}`,
            ...tenantHeaders(tenant),
          },
          body: JSON.stringify({
            type: 'agent.session.input.message',
            input: [{ type: 'text', text }],
          }),
        },
      );
      if (response.status !== 202) {
        throw new Error(
          `Loop skill input returned ${response.status}: ${await response.text()}`,
        );
      }
      return waitForTerminal(
        springUrl,
        tenant,
        loopSession.id,
        after,
        harness,
        120_000,
      );
    };
    const listed = await sendLoopInput('/loop list', created.lastSequence);
    const cleared = await sendLoopInput('/loop clear', listed.lastSequence);

    // waitForTerminal resolves on any terminal event, turn.failed included;
    // each /loop turn must settle as exactly one turn.completed, or the arm
    // would attest a lifecycle for a turn the server recorded as failed.
    // waitForTerminal は turn.failed を含むどの終端イベントでも resolve する。/loop の各ターンは
    // ちょうど 1 件の turn.completed で終わっていなければならず、そうでないとサーバーが失敗と
    // 記録したターンのライフサイクルを「合格」として証明してしまう。
    for (const [label, turn] of [
      ['create', created],
      ['list', listed],
      ['clear', cleared],
    ] as const) {
      const terminals = turn.events.filter((event) => event.terminal);
      if (terminals.length !== 1 || terminals[0].type !== 'turn.completed') {
        throw new Error(
          `Loop-skill ${label} turn ended with ${JSON.stringify(terminals.map((event) => event.type))}`,
        );
      }
    }

    const loopRequests = (fake?.requests ?? []).filter(
      (request) => request.body['stream'] === true,
    );
    // The skill body must reach the model before its first round, in the
    // Skill tool result — not merely surface in some later round's history.
    // Discriminate the cron sidecar from the union one with phrases verified
    // against the committed assets: 'requires a fixed interval' is cron-only,
    // 'LoopWakeup' is absent from cron but present in union/wakeup/bundled.
    // スキル本文は、後のどこかのラウンドの履歴に現れるだけでなく、モデルの最初のラウンドより前に
    // Skill ツールの結果としてモデルに届いていなければならない。cron 版サイドカーと union 版を、
    // コミット済みアセットで確認済みのフレーズで区別する: 'requires a fixed interval' は cron 版だけ、
    // 'LoopWakeup' は cron 版には無く union/wakeup/同梱版にある。
    const cronOnlyPhrase = 'requires a fixed interval';
    const unionMarker = 'LoopWakeup';
    const cronBody = readSidecar('cron').body;
    const unionBody = readSidecar('union').body;
    if (
      !cronBody.includes(cronOnlyPhrase) ||
      unionBody.includes(cronOnlyPhrase) ||
      cronBody.includes(unionMarker) ||
      !unionBody.includes(unionMarker)
    ) {
      throw new Error(
        'Loop sidecar discriminators drifted; update the loop-skill arm',
      );
    }
    const firstRoundMessages = (
      Array.isArray(loopRequests[0]?.body['messages'])
        ? loopRequests[0].body['messages']
        : []
    ) as { role?: string }[];
    // Bidirectional replace-path attestation: the loop import's marker must be
    // gone (replaced by the server variant) while the probe skill's marker
    // remains (caller skills reached admission). See assertCallerImportReplaced.
    // 置換経路の双方向の証明: loop インポートのマーカーは消え（サーバー版に置換された）、検証用
    // スキルのマーカーは残る（呼び出し側スキルが受付に届いた）。詳細は assertCallerImportReplaced を参照。
    assertCallerImportReplaced(
      firstRoundMessages,
      callerImportMarker,
      callerProbeMarker,
    );
    if (
      JSON.stringify(firstRoundMessages).includes('defaults to session-only')
    ) {
      throw new Error(
        'Model received the local bundled loop body, not the Managed variant',
      );
    }
    const skillBodyMessage = firstRoundMessages.find(
      (message) =>
        message.role === 'tool' &&
        JSON.stringify(message).includes(cronOnlyPhrase),
    );
    if (!skillBodyMessage) {
      throw new Error(
        'Managed cron loop body did not reach the model before its first round',
      );
    }
    if (JSON.stringify(skillBodyMessage).includes(unionMarker)) {
      throw new Error(
        'Model received the union loop body, not the cron variant',
      );
    }
    // The cron tools are native harness tools (not broker-mediated), so their
    // execution is witnessed by the tool results reaching the model, not by
    // ma_tool_execution. Match the structured call ids: 'loop-cron-create' is
    // a prefix of the delete fixture's 'loop-cron-created' argument, so a
    // substring match could witness the create from the delete's error text.
    // The created schedule's prompt must echo back in the cron_list result —
    // proving create -> list lifecycle, not just that the model emitted calls.
    // cron ツールは Harness ネイティブのツール（Broker 経由ではない）なので、その実行は
    // ma_tool_execution ではなく「モデルに届いたツール結果」で確認する。照合は構造化された call id で
    // 行う: 'loop-cron-create' は delete 用フィクスチャの 'loop-cron-created' 引数の接頭辞なので、
    // 部分一致だと delete のエラー文から create を見つけたことにしてしまう恐れがある。作成した
    // スケジュールの prompt が cron_list の結果に現れること — これで、モデルが呼び出しを出した
    // だけでなく create → list のライフサイクルが成立したことを証明する。
    const loopToolResults = loopRequests.flatMap((request) =>
      (Array.isArray(request.body['messages'])
        ? request.body['messages']
        : []
      ).filter((message) => (message as { role?: string }).role === 'tool'),
    );
    const toolResultFor = (callId: string) =>
      loopToolResults.find(
        (message) =>
          (message as { tool_call_id?: string }).tool_call_id === callId,
      );
    const calledIds = new Set(
      loopRequests.flatMap((request) =>
        (Array.isArray(request.body['messages'])
          ? request.body['messages']
          : []
        )
          .filter(
            (message) => (message as { role?: string }).role === 'assistant',
          )
          .flatMap(
            (message) =>
              (message as { tool_calls?: { id?: string }[] }).tool_calls ?? [],
          )
          .map((call) => call.id),
      ),
    );
    const cronCallIds = [
      'loop-cron-create',
      'loop-cron-list',
      'loop-cron-delete',
    ];
    for (const callId of cronCallIds) {
      if (!calledIds.has(callId)) {
        throw new Error(`Cron tool ${callId} was never called`);
      }
      if (!toolResultFor(callId)) {
        throw new Error(`Cron tool ${callId} produced no tool result`);
      }
    }
    const createResult = toolResultFor('loop-cron-create');
    const listResult = toolResultFor('loop-cron-list');
    if (!JSON.stringify(listResult ?? {}).includes('/loop check the deploy')) {
      throw new Error(
        `cron_list did not echo the created schedule; create -> list lifecycle not witnessed. createResult=${JSON.stringify(createResult ?? {}).slice(0, 800)} listResult=${JSON.stringify(listResult ?? {}).slice(0, 800)}`,
      );
    }
    // The clear leg must retire the schedule the store actually minted:
    // cron_create prints its id, and a successful retire answers
    // "Retired cron schedule <id>." — a 404 automation_not_found result would
    // satisfy a mere presence check while the automation stays live.
    // clear 段は、ストアが実際に払い出したスケジュールを削除しなければならない: cron_create は
    // その id を出力し、削除が成功すると "Retired cron schedule <id>." と答える。404 の
    // automation_not_found 結果でも単なる存在チェックは満たせてしまうが、その場合は自動化が生き残る。
    const createdScheduleId = /asch_[0-9a-f]{32}/.exec(
      JSON.stringify(createResult ?? {}),
    )?.[0];
    if (!createdScheduleId) {
      throw new Error(
        `cron_create printed no automation id; createResult=${JSON.stringify(createResult ?? {}).slice(0, 800)}`,
      );
    }
    const deleteResult = toolResultFor('loop-cron-delete');
    if (
      !JSON.stringify(deleteResult ?? {}).includes(
        `Retired cron schedule ${createdScheduleId}.`,
      )
    ) {
      throw new Error(
        `cron_delete did not retire ${createdScheduleId}; deleteResult=${JSON.stringify(deleteResult ?? {}).slice(0, 800)}`,
      );
    }
    resultJson = JSON.stringify(
      {
        mode: 'loop-skill',
        sessionId: loopSession.id,
        definitionId: definition.id,
        modelRounds: loopRequests.length,
        // The three witnessed calls, not a cumulative tool-message count:
        // chat-completions bodies repeat every prior result, so the flattened
        // length grows with the round count instead of the executions.
        // 累積のツールメッセージ数ではなく、確認できた 3 つの呼び出しを数える: chat-completions の
        // 本文は過去の結果を毎回すべて繰り返すので、平坦化した件数は実行回数ではなくラウンド数に応じて増える。
        cronToolResults: cronCallIds.filter(
          (callId) => toolResultFor(callId) !== undefined,
        ).length,
        managedSkillBody: true,
        cronCreate: true,
        cronList: true,
        cronDelete: true,
      },
      null,
      2,
    );
  }

  if (loopFire) {
    // The managed /loop scheduled-fire arm. The create turn drives
    // cron_create at the cron minimum cadence (*/1), then the runner sends
    // no further input: the Java scanner must claim the armed definition,
    // fire the next minute slot through the Harness relay, and the wake pump
    // must drive a model turn whose framing names that occurrence. The
    // ledger's fired row and the model round are tied to one occurrence by
    // assertScheduledFireWitness; a /loop clear turn then retires the
    // schedule so no live every-minute definition survives the arm.
    //
    // 日本語
    // マネージドな /loop スケジュール発火シナリオ。create ターンが cron の最小間隔（*/1）で
    // cron_create を駆動し、その後ランナーは何も入力しない: Java のスキャナーが設定済みの定義を
    // 取得（claim）し、Harness の中継経由で次の 1 分枠を発火させ、起床ポンプがその発生を枠組みに
    // 含むモデルターンを駆動しなければならない。台帳の fired 行とモデルラウンドは
    // assertScheduledFireWitness で同一の発生に結び付けられる。最後に /loop clear ターンで
    // スケジュールを削除し、毎分動く定義がシナリオ後に残らないようにする。
    const fireDefinitionResponse = await fetch(`${springUrl}/v1/agents`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'idempotency-key': `loop-fire-definition-${Date.now()}`,
        ...tenantHeaders(tenant),
      },
      body: JSON.stringify({
        model: {},
        instructions: '',
        tools: [
          { type: 'hosted_profile', profile: 'hosted-workspace-files/4' },
        ],
        permission_policy: {},
      }),
    });
    if (fireDefinitionResponse.status !== 202) {
      throw new Error(
        `Loop fire definition create returned ${fireDefinitionResponse.status}: ${await fireDefinitionResponse.text()}`,
      );
    }
    const fireDefinition = (await fireDefinitionResponse.json()) as {
      id: string;
    };
    // No caller skills: files/4 admission injects the variant
    // unconditionally, and the replace path already has its bidirectional
    // attestation in the skill arm (design D4).
    // 呼び出し側スキルは載せない: files/4 の受付は variant を無条件に注入し、置換経路はすでに
    // スキル系シナリオで双方向に証明済み（設計 D4）。
    const fireCreate = await fetch(`${springUrl}/v1/agents/sessions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'idempotency-key': `loop-fire-create-${Date.now()}`,
        ...tenantHeaders(tenant),
      },
      body: JSON.stringify({
        agent_id: fireDefinition.id,
        input: [{ type: 'text', text: `/loop 1m ${loopFirePrompt}` }],
        workspace: { workspace_id: boundWorkspaceId },
        metadata: { title: 'Managed /loop scheduled-fire E2E' },
      }),
    });
    if (fireCreate.status !== 202) {
      throw new Error(
        `Loop fire Session create returned ${fireCreate.status}: ${await fireCreate.text()}`,
      );
    }
    const fireSession = (await fireCreate.json()) as { id: string };
    const fireCreated = await waitForTerminal(
      springUrl,
      tenant,
      fireSession.id,
      0,
      harness,
      120_000,
    );
    const sendFireInput = async (text: string, after: number) => {
      const response = await fetch(
        `${springUrl}/v1/agents/sessions/${fireSession.id}/events`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'idempotency-key': `loop-fire-${text.replace(/\W+/g, '-')}-${Date.now()}`,
            ...tenantHeaders(tenant),
          },
          body: JSON.stringify({
            type: 'agent.session.input.message',
            input: [{ type: 'text', text }],
          }),
        },
      );
      if (response.status !== 202) {
        throw new Error(
          `Loop fire input returned ${response.status}: ${await response.text()}`,
        );
      }
      return waitForTerminal(
        springUrl,
        tenant,
        fireSession.id,
        after,
        harness,
        120_000,
      );
    };
    const streamedRounds = () =>
      (fake?.requests ?? []).filter(
        (request) => request.body['stream'] === true,
      );
    const latestUserText = (request: { body: Record<string, unknown> }) =>
      latestClientUserText(request.body['messages']);
    // The create turn's rounds are exactly those whose latest user text is
    // the /loop input (the wake round's latest user text is the framing, so
    // it never joins this set — the negative below is race-free). None of
    // them may carry the automation framing: the fire round must be new.
    // create ターンのラウンドは、最新 user テキストが /loop 入力であるものにちょうど一致する
    // （起床ラウンドの最新 user テキストは枠組み文なので、この集合には決して入らない — 下の否定検査に
    // 競合はない）。これらのどれも自動化の枠組みを含んではならない: 発火ラウンドは新しいものであるべき。
    const createRounds = streamedRounds().filter((request) =>
      latestUserText(request).includes('/loop 1m'),
    );
    if (createRounds.length === 0) {
      throw new Error('No model round ran the /loop create input');
    }
    for (const request of createRounds) {
      if (
        JSON.stringify(request.body['messages']).includes(
          'Scheduled automation:',
        )
      ) {
        throw new Error(
          'A create-turn round already carried the automation framing; the fire round is not new',
        );
      }
    }
    const fireToolResult = (callId: string) =>
      streamedRounds()
        .flatMap((request) =>
          Array.isArray(request.body['messages'])
            ? request.body['messages']
            : [],
        )
        .find(
          (message) =>
            (message as { role?: string }).role === 'tool' &&
            (message as { tool_call_id?: string }).tool_call_id === callId,
        );
    const fireCreateResult = fireToolResult('loop-fire-create');
    const fireScheduleId = /asch_[0-9a-f]{32}/.exec(
      JSON.stringify(fireCreateResult ?? {}),
    )?.[0];
    if (!fireScheduleId) {
      throw new Error(
        `cron_create printed no automation id; createResult=${JSON.stringify(fireCreateResult ?? {}).slice(0, 800)}`,
      );
    }
    // No client input from here: the scanner's fire must drive a wake turn on
    // its own. A harness-driven wake turn does not ride the public turn event
    // stream — that stream is written by the control plane's dispatched-turn
    // pipeline — so its public lifecycle is the automation run mirror, whose
    // state settles from the wake turn's own committed result. The wake is
    // therefore witnessed on the runs route: an occurrence the scanner fired,
    // settled completed. The budget covers the worst-case minute-boundary
    // wait plus the 1s tick, the relay and the turn (design D2).
    //
    // 日本語
    // ここからはクライアント入力なし: スキャナーの発火が自力で起床ターンを駆動しなければならない。
    // Harness が駆動する起床ターンは公開ターンイベントストリームには乗らない（そのストリームは
    // コントロールプレーンのディスパッチ済みターンのパイプラインが書く）。そのため公開上のライフサイクルは
    // 自動化の実行（run）ミラーであり、その状態は起床ターン自身のコミット済み結果から確定する。
    // したがって起床は runs ルートで確認する: スキャナーが発火させ、completed で確定した発生。
    // 待ち時間の予算は、最悪の分境界待ち + 1 秒 tick + 中継 + ターン分を見込む（設計 D2）。
    let fireRuns: Record<string, unknown>[] = [];
    let firedRun: Record<string, unknown> | undefined;
    await waitUntil(
      'Scheduled fire ledger row',
      async () => {
        const page = await fetchJson<PublicList<Record<string, unknown>>>(
          `${springUrl}/v1/agent-automations/${fireScheduleId}/runs?limit=100`,
          { headers: tenantHeaders(tenant) },
        );
        fireRuns = page.data;
        firedRun = fireRuns.find(
          (row) =>
            row['trigger'] === 'scheduled' &&
            row['outcome'] === 'fired' &&
            row['state'] === 'completed',
        );
        return firedRun !== undefined;
      },
      150_000,
      harness,
    );
    // The fire's prompt must have reached the model in a round whose latest
    // user text is the automation framing — the wake turn the completed
    // occurrence settles. The fake model answers that round with the wake
    // marker and no tools, so the completed run proves the marker answer ran.
    // 発火のプロンプトは、最新 user テキストが自動化の枠組み文であるラウンド — completed の発生が
    // 確定させた起床ターン — でモデルに届いていなければならない。偽モデルはそのラウンドにツールなしで
    // 起床マーカーを返すので、completed の run はマーカー応答が実行されたことの証明になる。
    const wakeRequest = streamedRounds().find((request) =>
      latestUserText(request).includes('Scheduled automation:'),
    );
    if (!wakeRequest) {
      throw new Error('No model round carried the automation framing');
    }
    const wakeFraming = latestUserText(wakeRequest);
    if (!wakeFraming.includes(loopFirePrompt)) {
      throw new Error(
        `The fire's prompt never reached the model; framing=${wakeFraming.slice(0, 1500)}`,
      );
    }
    const { occurrenceKey } = assertScheduledFireWitness(
      fireRuns,
      wakeFraming,
      fireScheduleId,
    );
    // The clear leg is a client turn: it rides the public event stream (the
    // wake turn added none), and its terminal proves the schedule stays
    // cancellable after a fire.
    // clear 段はクライアントのターンなので公開イベントストリームに乗る（起床ターンは何も追加しなかった）。
    // その終端が、発火後もスケジュールが取り消し可能であることを証明する。
    const fireCleared = await sendFireInput(
      '/loop clear',
      fireCreated.lastSequence,
    );
    for (const [label, turn] of [
      ['create', fireCreated],
      ['clear', fireCleared],
    ] as const) {
      const terminals = turn.events.filter((event) => event.terminal);
      if (terminals.length !== 1 || terminals[0].type !== 'turn.completed') {
        throw new Error(
          `Loop-fire ${label} turn ended with ${JSON.stringify(terminals.map((event) => event.type))}`,
        );
      }
    }
    const fireDeleteResult = fireToolResult('loop-fire-delete');
    if (
      !JSON.stringify(fireDeleteResult ?? {}).includes(
        `Retired cron schedule ${fireScheduleId}.`,
      )
    ) {
      throw new Error(
        `cron_delete did not retire ${fireScheduleId}; deleteResult=${JSON.stringify(fireDeleteResult ?? {}).slice(0, 800)}`,
      );
    }
    resultJson = JSON.stringify(
      {
        mode: 'loop-fire',
        sessionId: fireSession.id,
        definitionId: fireDefinition.id,
        scheduleId: fireScheduleId,
        occurrenceKey,
        fireTrigger: firedRun?.['trigger'],
        fireOutcome: firedRun?.['outcome'],
        fireState: firedRun?.['state'],
        scheduledFire: true,
        wakeModelRound: true,
        cronDelete: true,
        modelRounds: streamedRounds().length,
      },
      null,
      2,
    );
  }

  // 【補足】フェイルオーバー系シナリオの本体（ファイル内で最も長いブロック）。流れ:
  // 1. 公開 API でセッションを作成し、最初のターンを送る
  // 2. モード別に「クラッシュさせる地点」まで進める（ツール実行開始の保留、承認待ち、
  //    ストリーミング途中の保留など）
  // 3. 所有者（Harness、または Harness+Spring）を kill / SIGSTOP で凍結する
  // 4. 交代先（replacement）の Spring/Harness/Runtime を起動し、保留を解放する
  // 5. 回復したターンの結果（公開イベント・DB の行・ワークスペース上の副作用ファイル）を検証し、
  //    「ツールがちょうど 1 回だけ実行された」「回答が欠けず重複もない」ことなどを確認する
  if (durableFailover) {
    const createResponse = await fetch(`${springUrl}/v1/agents/sessions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'idempotency-key': `failover-create-${Date.now()}`,
        ...tenantHeaders(tenant),
      },
      body: JSON.stringify({
        agent_id: 'qwen-code',
        input: [
          {
            type: 'text',
            text: continuationFailover
              ? approvalFault === 'after-earlier-tools'
                ? `${continuationMarker}. ${b3BudgetDirective} Execute the requested tools and reply exactly ${continuationResponse}.`
                : `${continuationMarker}. Execute the requested tool once and reply exactly ${continuationResponse}.`
              : inflightFailover
                ? `${inflightMarker}. Execute the requested tool once and reply exactly ${inflightResponse}.`
                : modelRoundFailover
                  ? `${modelRoundMarker}. Use no tools and reply exactly ${modelRoundResponse}.`
                  : bigOutput
                    ? `${failoverFirstMarker}. Produce the configured long answer.`
                    : `${failoverFirstMarker}. Reply exactly ${failoverFirstResponse}.`,
          },
        ],
        ...(workspaceTurns || commandRewriteRecovery
          ? { workspace: { workspace_id: boundWorkspaceId } }
          : {}),
        ...(commandRewritePin ? { extensionPins: [commandRewritePin] } : {}),
        metadata: {
          title: continuationFailover
            ? 'Managed continuation owner failover E2E'
            : inflightFailover
              ? 'Managed in-flight owner failover E2E'
              : frozenControlPlane
                ? 'Managed frozen control-plane fencing E2E'
                : modelRoundFailover
                  ? 'Managed model-round owner failover E2E'
                  : bigOutput
                    ? 'Managed long-answer persistence E2E'
                    : 'Managed Session owner failover E2E',
        },
      }),
    });
    if (createResponse.status !== 202) {
      throw new Error(
        `Failover Session create returned ${createResponse.status}: ${await createResponse.text()}`,
      );
    }
    const session = (await createResponse.json()) as PublicSession;
    let firstTurnLastSequence = 0;
    let formerDispatchOwner = '';
    let firstPrefixSequence = 0;
    // B2: the live SSE capture stays open across both Harness crashes; the
    // second prefix's sequence is hoisted so the audit can check its blanking.
    // B2: ライブ SSE の記録は 2 回の Harness クラッシュをまたいで開いたままにする。2 つ目の接頭辞の
    // sequence は、監査でその空白化を確認できるよう外側のスコープで宣言しておく。
    let b2LiveCapture: Promise<B2SseCapture> | undefined;
    let b2SecondPrefixSequence = 0;
    let b2AttemptIds: string[] = [];
    let heldExecutionStartPath: string | undefined;
    let originalExecutionCallId: string | undefined;
    let originalRuntimeSessionId: string | undefined;
    // The runtime_session_id column is written once at INSERT and never
    // rewritten, so an equality pin cannot fail. The harness-only arms
    // therefore also compare the row's own liveness metric before and
    // after the crash: a surviving worker's re-attach renews it.
    // runtime_session_id 列は INSERT 時に一度書かれるだけで書き換えられないので、等価比較では
    // 失敗しようがない。そこで harness-only 系では、クラッシュ前後でその行自身の生存指標
    // （ハートビート）も比較する: 生き残った Worker が再接続すれば更新される。
    function runtimeSessionHeartbeat(
      runtimeSessionId: string,
    ): [string, number] {
      const row = runMysql(
        mysqlPort,
        `SELECT last_active_at, record_version FROM qwen_managed_agent.ma_runtime_session WHERE runtime_session_id = ${sqlString(runtimeSessionId)}`,
      ).split('\t');
      if (row.length !== 2 || row[1].length === 0)
        throw new Error(`Runtime session row missing (${runtimeSessionId})`);
      return [row[0], Number(row[1])];
    }
    let firstRuntimeHeartbeat: [string, number] | undefined;
    // 【補足】ここから「クラッシュ地点まで進める」段階。モードごとに待つ条件が異なる:
    // inflight = ツール実行開始（:start）がプロキシで保留されるまで、approvalRecovery = 承認要求が
    // 出て（必要なら決定・障害注入して）バリアに達するまで、continuation / modelRound = 偽 LLM の
    // 接頭辞が公開フィードに現れて保留されるまで、それ以外 = 最初のターンが完了するまで。
    if (inflightFailover) {
      if (heldStartProxy === undefined) {
        throw new Error('In-flight failover did not start its Broker proxy');
      }
      try {
        await waitUntil(
          'Runtime execution start boundary',
          () => {
            const observations = heldStartProxy?.observations() ?? [];
            return (
              heldStartProxy?.heldPath() !== undefined ||
              observations.some((observation) =>
                / [45]\d\d(?: |$)/.test(observation),
              )
            );
          },
          120_000,
          harness,
        );
      } catch (error) {
        throw new Error(
          `Runtime execution start boundary failed; proxy=${heldStartProxy.observations().join(' | ') || 'no requests'}`,
          { cause: error },
        );
      }
      heldExecutionStartPath = heldStartProxy.heldPath();
      if (heldExecutionStartPath === undefined) {
        throw new Error(
          `Runtime execution start boundary failed; proxy=${heldStartProxy.observations().join(' | ') || 'no requests'}`,
        );
      }
    } else if (approvalRecovery) {
      await waitUntil(
        'Original requested approval',
        async () => {
          const page = await fetchJson<PublicList<Record<string, unknown>>>(
            `${springUrl}/v1/agents/sessions/${session.id}/actions?limit=100`,
            { headers: tenantHeaders(tenant) },
          );
          const requested = page.data.filter(
            (action) => action.state === 'requested',
          );
          if (requested.length !== 1) return false;
          originalApprovalId = String(requested[0].id);
          return originalApprovalId.startsWith(
            commandRewriteRecovery ? 'command_approval_' : 'tool_approval_',
          );
        },
        120_000,
        harness,
      );
      const actionFilter = `tenant_id=${sqlString(tenant)} AND session_id=${sqlString(session.id)} AND record_kind='ACTION' AND action_id=${sqlString(originalApprovalId!)}`;
      originalApprovalOptions = JSON.parse(
        runMysql(
          mysqlPort,
          `SELECT options_json FROM qwen_managed_agent.ma_session_record WHERE ${actionFilter}`,
        ),
      );
      if (
        originalApprovalOptions?.v !== 3 ||
        !originalApprovalOptions.continuationRef ||
        !Number.isSafeInteger(originalApprovalOptions.createdAt) ||
        !Number.isSafeInteger(originalApprovalOptions.expiresAt) ||
        originalApprovalOptions.expiresAt <= originalApprovalOptions.createdAt
      ) {
        throw new Error(
          `New approval omitted the recovery continuation or its deadline: version=${originalApprovalOptions?.v} createdAt=${originalApprovalOptions?.createdAt} expiresAt=${originalApprovalOptions?.expiresAt}`,
        );
      }
      originalApprovalPlan = JSON.parse(
        runMysql(
          mysqlPort,
          `SELECT CONVERT(inline_bytes USING utf8mb4) FROM qwen_managed_agent.ma_resource WHERE tenant_id=${sqlString(tenant)} AND session_id=${sqlString(session.id)} AND resource_id=${sqlString(originalApprovalOptions.continuationRef.resourceId)}`,
        ),
      );
      const expectedOriginalPlanCalls =
        approvalFault === 'sibling-approval' ? 2 : 1;
      const originalCommandInput = commandRewriteRecovery
        ? readCommandRewriteResource<{ command: string; timeout: number }>(
            mysqlPort,
            `tenant_id=${sqlString(tenant)} AND session_id=${sqlString(session.id)}`,
            originalApprovalOptions.inputRef!,
            'managed-extension-command-input',
          )
        : undefined;
      if (
        !originalApprovalPlan ||
        originalApprovalPlan.actionId !== originalApprovalId ||
        originalApprovalPlan.stage !== 'approval' ||
        (commandRewriteRecovery
          ? originalApprovalPlan.commandStep?.toolName !== 'shell' ||
            originalApprovalPlan.commandStep.inputRef.resourceId !==
              originalApprovalOptions.inputRef?.resourceId ||
            originalCommandInput?.command !== commandRewriteRewrittenFirst ||
            originalCommandInput?.timeout !== 120000
          : originalApprovalPlan.calls?.length !== expectedOriginalPlanCalls ||
            (approvalFault === 'sibling-approval' &&
              originalApprovalPlan.approvalOrdinal !== 0))
      ) {
        throw new Error(
          `Original saved approval plan does not identify the original ${commandRewriteRecovery ? 'rewritten command step' : `${expectedOriginalPlanCalls} call(s)`} at the first approval`,
        );
      }
      originalRuntimeSessionId = originalApprovalPlan.runtime.runtimeSessionId;
      const runtime = runMysql(
        mysqlPort,
        `SELECT binding_id, runtime_generation, workspace_generation, session_state FROM qwen_managed_agent.ma_runtime_session WHERE runtime_session_id=${sqlString(originalRuntimeSessionId!)}`,
      ).split('\t');
      if (
        runtime[0] !== originalApprovalPlan.runtime.bindingId ||
        runtime[1] !== originalApprovalPlan.runtime.generation ||
        runtime[2] !== originalApprovalPlan.runtime.workspaceGeneration ||
        runtime[3] !== 'READY'
      ) {
        throw new Error(
          `Saved approval Runtime binding differs from the real Broker: ${runtime.join(',')}`,
        );
      }
      firstRuntimeHeartbeat = runtimeSessionHeartbeat(
        originalRuntimeSessionId!,
      );
      await waitUntil(
        'Original durable await_action checkpoint',
        () => {
          const id = runMysql(
            mysqlPort,
            `SELECT latest_checkpoint_resource_id FROM qwen_managed_agent.ma_session_head WHERE tenant_id=${sqlString(tenant)} AND session_id=${sqlString(session.id)}`,
          );
          if (!id) return false;
          const bytes = runMysql(
            mysqlPort,
            `SELECT CONVERT(inline_bytes USING utf8mb4) FROM qwen_managed_agent.ma_resource WHERE tenant_id=${sqlString(tenant)} AND session_id=${sqlString(session.id)} AND resource_id=${sqlString(id)}`,
          );
          if (!bytes) return false;
          const checkpoint = JSON.parse(bytes);
          return (
            checkpoint.continuation?.phase === 'await_action' &&
            checkpoint.approval?.requestId === originalApprovalId
          );
        },
        10_000,
        harness,
      );
      const privateHead = runMysql(
        mysqlPort,
        `SELECT has_activity_diagnostics, latest_checkpoint_resource_id FROM qwen_managed_agent.ma_session_head WHERE tenant_id=${sqlString(tenant)} AND session_id=${sqlString(session.id)}`,
      ).split('\t');
      const checkpoint = JSON.parse(
        runMysql(
          mysqlPort,
          `SELECT CONVERT(inline_bytes USING utf8mb4) FROM qwen_managed_agent.ma_resource WHERE tenant_id=${sqlString(tenant)} AND session_id=${sqlString(session.id)} AND resource_id=${sqlString(privateHead[1])}`,
        ),
      );
      if (
        privateHead[0] !== '1' ||
        checkpoint.continuation?.phase !== 'await_action' ||
        checkpoint.approval?.requestId !== originalApprovalId
      ) {
        throw new Error(
          'Approval snapshot was not committed before the crash barrier',
        );
      }
      const executionCount = Number(
        runMysql(
          mysqlPort,
          'SELECT COUNT(*) FROM qwen_managed_agent.ma_tool_execution',
        ),
      );
      if (
        executionCount !== 0 ||
        existsSync(inflightSideEffect) ||
        (commandRewriteRecovery &&
          (existsSync(commandRewriteFirstEffect) ||
            existsSync(commandRewriteSecondEffect)))
      )
        throw new Error('Tool ran before the original approval');
      saveEvidence('original-approval.json', {
        actionId: originalApprovalId,
        options: originalApprovalOptions,
        plan: originalApprovalPlan,
        originalRuntime: runtime,
        activityDiagnostics: privateHead[0] === '1',
        checkpointPhase: checkpoint.continuation.phase,
        executionCount,
        physicalFileExists: existsSync(inflightSideEffect),
      });
    } else if (continuationFailover) {
      await waitUntil(
        'Continuation partial text',
        async () => {
          const page = await fetchJson<PublicList<PublicEvent>>(
            `${springUrl}/v1/agents/sessions/${session.id}/events?after=0&limit=100`,
            { headers: tenantHeaders(tenant) },
          );
          return page.data.some(
            (event) =>
              event.type === 'item.output_text.delta' &&
              eventText(event).includes(continuationPartial),
          );
        },
        120_000,
        harness,
      );
      const execution = runMysql(
        mysqlPort,
        'SELECT execution_call_id, execution_state, dispatch_generation, runtime_session_id FROM qwen_managed_agent.ma_tool_execution',
      ).split('\t');
      const sideEffectBytes = existsSync(inflightSideEffect)
        ? readFileSync(inflightSideEffect, 'utf8')
        : '';
      if (
        execution.length !== 4 ||
        execution[0]?.length === 0 ||
        execution[1] !== 'SETTLED' ||
        execution[2] !== '1' ||
        execution[3]?.length === 0 ||
        sideEffectBytes !== inflightSideEffectContent
      ) {
        throw new Error(
          `Continuation boundary was not durable: execution=${execution.join(',')} sideEffect=${JSON.stringify(sideEffectBytes)}`,
        );
      }
      originalExecutionCallId = execution[0];
      originalRuntimeSessionId = execution[3];
      if (harnessOnly)
        firstRuntimeHeartbeat = runtimeSessionHeartbeat(
          originalRuntimeSessionId,
        );
    } else if (modelRoundFailover) {
      // The crash point is the first model round of a Session with no
      // Workspace: the provider already streamed a prefix the public feed
      // shows, and nothing but the saved model request can continue it.
      // クラッシュ地点は、ワークスペースを持たないセッションの最初のモデルラウンド: プロバイダーは
      // すでに公開フィードに見える接頭辞をストリームしており、それを継続できるのは保存済みの
      // モデルリクエストだけ。
      if (harnessOnly) {
        // B2: subscribe to the live public view before the first prefix. The
        // stream is control-plane-owned, so this one connection survives both
        // Harness crashes; Spring reconciles from after=0 on connect, so a
        // slightly late subscribe still sees every frame. The terminal is a
        // progress signal; the drain window keeps reading so a double
        // projection is observed (R1-2).
        // B2: 最初の接頭辞の前にライブ公開ビューを購読。接続は 2 回のクラッシュを生き延び、
        // after=0 から整合されるので遅れても全フレームが見える。終端後も排出して二重投影を観測（R1-2）。
        b2LiveCapture = readPublicSse(springUrl, session.id, {
          tenantId: tenant,
          after: 0,
          until: (events) => events.some((event) => event.terminal),
          timeoutMs: 240_000,
        });
        // Awaited only at the audit; without this observer a capture that
        // fails — or that the teardown aborts on an early arm failure — is an
        // unhandled rejection that exits before the children are stopped
        // (R1-1). The audit's await still sees the real rejection.
        // await するのは監査の時点だけ。このハンドラーが無いと、失敗した記録 — あるいはシナリオの早期
        // 失敗で後片付けが中断させた記録 — が「未処理の reject（unhandled rejection）」となり、子プロセスを
        // 止める前にプロセスが終了してしまう（R1-1）。監査側の await は本物の reject をそのまま受け取る。
        b2LiveCapture.catch(() => undefined);
      }
      await waitUntil(
        'First model round partial text',
        async () =>
          (await publicTranscript(springUrl, tenant, session.id)).text ===
          modelRoundPartials[0],
        120_000,
        harness,
      );
      firstPrefixSequence = Math.min(
        ...deltaSequences(
          (await publicTranscript(springUrl, tenant, session.id)).events,
          modelRoundPartials[0],
        ),
      );
    } else {
      const firstTurn = await waitForTerminal(
        springUrl,
        tenant,
        session.id,
        0,
        spring,
      );
      firstTurnLastSequence = firstTurn.lastSequence;
      const firstTerminal = firstTurn.events.find((event) => event.terminal);
      if (firstTerminal?.type !== 'turn.completed') {
        const storeHead = runMysql(
          mysqlPort,
          `SELECT state, writer_generation, writer_id, writer_lease_until, ${databaseEpochMillisSql} AS observed_now, journal_revision, committed_sequence FROM qwen_managed_agent.ma_session_head WHERE tenant_id=${sqlString(tenant)} AND session_id=${sqlString(session.id)}`,
        );
        throw new Error(
          `First failover Turn ended with ${firstTerminal?.type ?? 'no terminal event'}; store head=${storeHead || 'missing'}`,
        );
      }
      if (bigOutput) {
        const modelRequests = fake?.requests.filter(
          ({ body }) => body['stream'] === true,
        );
        if (modelRequests?.length !== 1)
          throw new Error('The long answer must complete without model retry');
        assertStoredAnswer(
          mysqlPort,
          tenant,
          session.id,
          failoverFirstResponse,
        );
        assertPublicAnswer(firstTurn.events, failoverFirstResponse);
      }
    }

    // 【補足】以降の SQL で繰り返し使う WHERE 条件（テナント + セッション）。
    // harness_boot_id は「どの Harness プロセスの起動がこのセッションを持っているか」を示し、
    // 交代後に別の値へ変わったことで所有者交代を確認する。
    const sessionFilter = `tenant_id=${sqlString(tenant)} AND session_id=${sqlString(session.id)}`;
    const firstBootId = runMysql(
      mysqlPort,
      `SELECT harness_boot_id FROM qwen_managed_agent.ma_session WHERE ${sessionFilter}`,
    );
    const firstHead = runMysql(
      mysqlPort,
      `SELECT writer_generation, journal_revision, committed_sequence FROM qwen_managed_agent.ma_session_head WHERE ${sessionFilter}`,
    )
      .split('\t')
      .map(Number);
    if (
      firstBootId.length === 0 ||
      firstHead.length !== 3 ||
      firstHead.some((value) => !Number.isSafeInteger(value) || value < 1)
    ) {
      throw new Error(
        `First owner did not commit a durable private Session: boot=${firstBootId} head=${firstHead.join(',')}`,
      );
    }
    if (inflightFailover) {
      const execution = runMysql(
        mysqlPort,
        'SELECT execution_call_id, execution_state, dispatch_generation, runtime_session_id FROM qwen_managed_agent.ma_tool_execution',
      ).split('\t');
      const latestCheckpoint = runMysql(
        mysqlPort,
        `SELECT latest_checkpoint_resource_id FROM qwen_managed_agent.ma_session_head WHERE ${sessionFilter}`,
      );
      if (
        execution.length !== 4 ||
        execution[0]?.length === 0 ||
        execution[1] !== 'PREPARED' ||
        execution[2] !== '0' ||
        execution[3]?.length === 0 ||
        latestCheckpoint.length === 0 ||
        !heldExecutionStartPath?.includes(
          encodeURIComponent(execution[0] ?? ''),
        ) ||
        existsSync(inflightSideEffect)
      ) {
        throw new Error(
          `In-flight boundary was not durable before start: execution=${execution.join(',')} checkpoint=${latestCheckpoint || 'missing'} sideEffect=${existsSync(inflightSideEffect)}`,
        );
      }
      originalExecutionCallId = execution[0];
      originalRuntimeSessionId = execution[3];
      if (harnessOnly)
        firstRuntimeHeartbeat = runtimeSessionHeartbeat(
          originalRuntimeSessionId,
        );
    }

    // 【補足】ここから所有者を止める段階。freeze = Harness を SIGSTOP・Spring を kill、
    // frozenControlPlane = Harness と Spring の両方を SIGSTOP（生きたまま応答しない）、
    // harnessOnly = Harness だけ kill、それ以外 = Harness と Spring を両方 kill。
    if (freeze) {
      // Freeze the writer side only: stopping the original Harness (the
      // lease holder) fences it against mutation on wake. Assert liveness
      // first — a setup that already died would make the freeze a no-op
      // and every later wake assertion vacuous.
      // 書き込み側だけを凍結する: 元の Harness（リース保持者）を停止させ、起こされたときに変更できない
      // よう締め出し（fence）の対象にする。先に生存を確認する — 準備段階ですでに死んでいたら凍結は
      // 何もせず、後の起床時の検証はすべて空虚になってしまう。
      // 【補足】SIGSTOP はプロセスを殺さずに一時停止させるシグナル（SIGCONT で再開）。
      // 「応答しないが生きている旧所有者」を再現するために使う。
      if (!processTreeExists(harness.child)) {
        throw new Error(
          'The original Harness died before the freeze: cannot freeze a dead owner',
        );
      }
      // The original Spring must actually die — reclaiming its workspace
      // binding requires death evidence from /proc liveness, and a
      // SIGSTOPped JVM still reads as alive there.
      // 元の Spring は本当に死ななければならない — そのワークスペースのバインディングを回収するには
      // /proc の生存情報による「死亡の証拠」が必要で、SIGSTOP した JVM はそこでは生きているように見える。
      await signalProcessTree(harness.child, 'SIGSTOP');
      await crashProcess(
        spring.child,
        'Spring Managed Agent Server (original)',
      );
    } else if (frozenControlPlane) {
      // Unlike --freeze, the former Spring survives too: no Workspace is
      // bound, so no Runtime reclaim needs its death. Its claim is the stale
      // authority the wake must not be able to use.
      // --freeze と違い、旧 Spring も生き残る: ワークスペースがバインドされていないので、Runtime の
      // 回収にその死は不要。旧 Spring の claim は、起床後に使えてはならない古い権限そのもの。
      formerDispatchOwner = runMysql(
        mysqlPort,
        `SELECT dispatch_owner FROM qwen_managed_agent.ma_turn WHERE ${sessionFilter}`,
      );
      if (!/^[0-9a-f-]{36}$/.test(formerDispatchOwner)) {
        throw new Error(
          `The original control plane held no dispatch claim to freeze: owner=${formerDispatchOwner || 'none'}`,
        );
      }
      const formerPair = [
        [harness, `${hostedHarnessLabel} (original)`],
        [spring, 'Spring Managed Agent Server (original)'],
      ] as const;
      for (const [child, name] of formerPair) {
        if (!processTreeExists(child.child)) {
          throw new Error(`${name} died before the freeze`);
        }
        frozenChildren.push(child);
      }
      // A stop that lands inside a store transaction keeps its row locks for
      // the whole freeze, and the replacement's claim then fails on a lock
      // wait instead of meeting the fence. Only the frozen pair talks to
      // MySQL at this point, so any open InnoDB transaction is theirs:
      // resume them briefly and stop again.
      // Store のトランザクション中に停止すると、凍結の間ずっと行ロックが保持され、交代先の claim は
      // 締め出し（fence）に出会う前にロック待ちで失敗してしまう。この時点で MySQL と話しているのは
      // 凍結した 2 プロセスだけなので、開いている InnoDB トランザクションはすべてそれらのもの:
      // 少しだけ再開させてから再び停止する（トランザクションが無くなるまで繰り返す）。
      for (let attempt = 0; ; attempt += 1) {
        for (const [child] of formerPair) {
          signalProcessTree(child.child, 'SIGSTOP');
        }
        if (
          runMysql(
            mysqlPort,
            'SELECT COUNT(*) FROM information_schema.innodb_trx',
          ) === '0'
        ) {
          break;
        }
        if (attempt === 100) {
          throw new Error(
            'The original control plane never stopped outside a store transaction',
          );
        }
        for (const [child] of formerPair) {
          signalProcessTree(child.child, 'SIGCONT');
        }
        // InnoDB reuses its transaction snapshot until no reader has
        // queried it for 100ms; faster polling can keep a stale busy view.
        // InnoDB は 100ms 間どの読み手も問い合わせなくなるまでトランザクションのスナップショットを
        // 再利用する。それより速くポーリングすると、古い「使用中」のビューを見続けてしまう。
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
    } else if (harnessOnly) {
      // Kill only the Harness: a live control plane must adopt the next
      // generation instead of failing every bound Session (G3).
      // Harness だけを kill する: 生きているコントロールプレーンは、バインド済みのセッションを
      // すべて失敗させるのではなく、次の世代の Harness を受け入れなければならない（G3）。
      await crashChild(harness.child, `${hostedHarnessLabel} (original)`);
    } else {
      await Promise.all([
        crashChild(harness.child, `${hostedHarnessLabel} (original)`),
        inflightFailover || continuationFailover
          ? crashProcess(spring.child, 'Spring Managed Agent Server (original)')
          : crashChild(spring.child, 'Spring Managed Agent Server (original)'),
      ]);
    }
    // 【補足】所有者が止まったので保留を解放する。旧所有者はもう応答を受け取れないため、
    // 偽 LLM の次の応答は必ず交代先の世代に届く。
    acceptReplacementContinuation = true;
    releaseContinuationHold();
    if (modelRoundFailover) advanceModelRound();
    await heldStartProxy?.close();
    heldStartProxy = undefined;
    if (!freeze && !frozenControlPlane) {
      // The frozen Harness keeps its home; the killed Spring's disk is
      // scrapped like any dead owner's.
      // 凍結した Harness は HOME を保持する。kill された Spring のディスクは、他の死んだ所有者と同様に破棄する。
      rmSync(harnessHome, { recursive: true, force: true });
    }
    if (!harnessOnly && !frozenControlPlane) {
      rmSync(runtimeHome, { recursive: true, force: true });
    }
    await waitUntil(
      'Managed Session writer lease expiry',
      (remainingMs) =>
        runMysql(
          mysqlPort,
          `SELECT IF(writer_lease_until IS NULL OR writer_lease_until < (${databaseEpochMillisSql}), 1, 0) FROM qwen_managed_agent.ma_session_head WHERE ${sessionFilter}`,
          remainingMs,
        ) === '1',
      10_000,
    );
    if (inflightFailover || continuationFailover || modelRoundFailover) {
      await waitUntil(
        'Managed Turn dispatch lease expiry',
        (remainingMs) =>
          runMysql(
            mysqlPort,
            `SELECT IF(dispatch_lease_until IS NULL OR dispatch_lease_until < (${databaseEpochMillisSql}), 1, 0) FROM qwen_managed_agent.ma_turn WHERE ${sessionFilter}`,
            remainingMs,
          ) === '1',
        10_000,
      );
    }

    let replacementSpring: typeof spring;
    let replacementSpringUrl: string;
    let replacementHarnessPort: number;
    let replacementBrokerUrl: string;
    // 【補足】交代先の起動準備。harnessOnly では Spring は元のまま（URL/ポートも同じ）で Harness だけ
    // 新しく起動し、それ以外では新しい Spring を別ポートで起動してから Harness を起動する。
    if (harnessOnly) {
      // The live Spring keeps its fixed Harness base URL, so the next
      // generation must answer on the same port; the same audit selectors
      // then read the original control plane.
      // 生きている Spring は Harness のベース URL を固定で持っているので、次の世代は同じポートで
      // 応答しなければならない。同じ監査用セレクターがそのまま元のコントロールプレーンを読む。
      replacementSpring = spring;
      replacementSpringUrl = springUrl;
      replacementHarnessPort = harnessPort;
      // The two pre-dispatch crash barriers hold the approved execution's
      // :start before the Broker sees it: after-prepare waits for the
      // durable PREPARED row, while after-decision only needs the decision
      // to commit. after-result must NOT be held here: its barrier is the
      // committed result, so holding :start would keep the execution at
      // PREPARED and its own wait for SETTLED could never succeed.
      // cleanup-failed keeps :start live and refuses the release instead.
      //
      // 日本語
      // ディスパッチ前の 2 つのクラッシュバリアは、承認された実行の :start を Broker に届く前に保留する:
      // after-prepare は永続的な PREPARED 行を待ち、after-decision は決定のコミットだけを待てばよい。
      // after-result はここで保留してはならない: そのバリアはコミット済みの結果なので、:start を
      // 保留すると実行は PREPARED のまま止まり、SETTLED を待つ処理が永遠に成功しなくなる。
      // cleanup-failed は :start を通したまま、代わりに解放（release）を拒否する。
      if (
        approvalFault === 'after-decision' ||
        approvalFault === 'after-prepare' ||
        approvalFault === 'cleanup-failed'
      ) {
        replacementBrokerProxy = await startHeldExecutionStartProxy(
          springUrl,
          approvalFault !== 'cleanup-failed',
          approvalFault === 'cleanup-failed',
        );
      }
      replacementBrokerUrl =
        replacementBrokerProxy?.baseUrl ?? replacementSpringUrl;
    } else {
      // Under --freeze the original Spring is dead, but the frozen Harness
      // still holds the session-store URL the original Spring handed it at
      // load (immutable after load). The replacement must answer on the
      // original Spring port so the woken former writer's store calls meet
      // a live, fencing control plane instead of a dead socket — otherwise
      // every post-wake assertion would hold by disconnection, not fencing.
      //
      // 日本語
      // --freeze では元の Spring は死んでいるが、凍結された Harness は、読み込み時に元の Spring から
      // 渡された session-store の URL を保持したまま（読み込み後は不変）。交代先は元の Spring と
      // 同じポートで応答しなければならない。そうすれば、起こされた旧書き込み側の Store 呼び出しは
      // 死んだソケットではなく、生きていて締め出しを行うコントロールプレーンに届く — そうでないと、
      // 起床後の検証はすべて「締め出し」ではなく「切断」によって成立してしまう。
      const replacementSpringPort = freeze ? springPort : await freePort();
      replacementHarnessPort = await freePort();
      replacementSpringUrl = `http://127.0.0.1:${replacementSpringPort}`;
      replacementSpring = start(
        java,
        springArguments,
        {
          env: {
            ...cleanEnvironment,
            HOME: replacementRuntimeHome,
            LANG: process.env['LANG'] ?? 'C',
            LC_ALL: process.env['LC_ALL'] ?? 'C',
            NO_PROXY: '127.0.0.1,localhost',
            QWEN_HOME: path.join(replacementRuntimeHome, '.qwen'),
            TMPDIR: temporary,
            no_proxy: '127.0.0.1,localhost',
            SERVER_PORT: String(replacementSpringPort),
            SPRING_DATASOURCE_PASSWORD: '',
            SPRING_DATASOURCE_URL: `jdbc:mysql://127.0.0.1:${mysqlPort}/qwen_managed_agent?useSSL=false&allowPublicKeyRetrieval=true`,
            SPRING_DATASOURCE_USERNAME: 'root',
            QWEN_MANAGED_AGENT_APPROVAL_MODE: approvalRecovery
              ? 'default'
              : 'yolo',
            QWEN_MANAGED_AGENT_APPROVAL_TIMEOUT:
              verificationMode === 'expiry' ? '30s' : '5m',
            QWEN_MANAGED_AGENT_CAPABILITY_DIGEST: capabilityDigest,
            QWEN_MANAGED_AGENT_HARNESS_BASE_URL: `http://127.0.0.1:${replacementHarnessPort}`,
            QWEN_MANAGED_AGENT_HARNESS_ENABLED: 'true',
            QWEN_MANAGED_AGENT_HARNESS_REQUEST_TIMEOUT: '120s',
            QWEN_MANAGED_AGENT_HARNESS_TOKEN: harnessToken,
            QWEN_MANAGED_AGENT_RUNTIME_TRUSTED_LOCAL_REBOOT_RECOVERY: 'false',
            ...(registerStorage
              ? {
                  QWEN_MANAGED_AGENT_RUNTIME_VERIFIED_WORKSPACE_RECOVERY_ENABLED:
                    'true',
                }
              : {}),
            QWEN_MANAGED_AGENT_TRUSTED_ACTOR_HEADER: trustedActorHeader,
            QWEN_MANAGED_AGENT_WORKSPACE_FILES_ENABLED: 'true',
            ...(runtimeTakeover
              ? {
                  QWEN_MANAGED_AGENT_RUNTIME_DURABLE_LOCAL_PROCESS:
                    process.platform === 'linux' ? 'true' : 'false',
                }
              : {
                  QWEN_MANAGED_AGENT_RUNTIME_DURABLE_LOCAL_PROCESS: 'false',
                }),
            QWEN_MANAGED_AGENT_DISPATCH_LEASE_DURATION: '2s',
            QWEN_MANAGED_AGENT_DISPATCH_LEASE_RENEW_INTERVAL: '500ms',
            QWEN_MANAGED_AGENT_DISPATCH_SCAN_DELAY: '200ms',
            QWEN_MANAGED_AGENT_SESSION_STORE_BASE_URL: replacementSpringUrl,
            QWEN_MANAGED_AGENT_SESSION_STORE_ENABLED: 'true',
            QWEN_MANAGED_AGENT_SESSION_STORE_WRITER_LEASE_DURATION: '5s',
            QWEN_MANAGED_AGENT_WORKSPACE_ID: workspaceId,
            QWEN_MANAGED_AGENT_RUNTIME_BROKER_ENABLED: 'true',
            QWEN_MANAGED_AGENT_RUNTIME_BROKER_TOKEN: brokerToken,
            QWEN_MANAGED_AGENT_RUNTIME_CREDENTIAL_KEY: credentialKey,
            QWEN_MANAGED_AGENT_RUNTIME_CREDENTIAL_KEY_ID: 'e2e-local-v1',
            QWEN_MANAGED_AGENT_RUNTIME_STATE_DIRECTORY: frozenControlPlane
              ? replacementRuntimeState
              : runtimeState,
            QWEN_MANAGED_AGENT_RUNTIME_WORKER_ENTRY: cliBundle,
            QWEN_MANAGED_AGENT_NODE_EXECUTABLE: process.execPath,
            QWEN_MANAGED_AGENT_WORKSPACE_CWD: workspace,
          },
        },
        'Replacement Spring Managed Agent Server',
      );
      await waitUntil(
        'Replacement Spring Managed Agent Server',
        async () => {
          const response = await fetch(
            `${replacementSpringUrl}/actuator/health`,
          );
          return response.ok;
        },
        60_000,
        replacementSpring,
      );

      if (inflightFailover) {
        replacementBrokerProxy = await startHeldExecutionStartProxy(
          replacementSpringUrl,
          false,
        );
      }
      replacementBrokerUrl =
        replacementBrokerProxy?.baseUrl ?? replacementSpringUrl;
    }

    // Every replacement generation answers on the same port with a fresh
    // home: the Harness-only model-round arm starts a third one after the
    // second dies mid-round.
    // 交代先の各世代は、同じポートで新しい HOME を使って応答する: Harness のみの model-round
    // シナリオでは、2 番目がラウンド途中で死んだ後に 3 番目を起動する。
    // 【補足】crashBeforeAssistantCommit / holdPendingSiblingApproval などの引数は、その世代だけに
    // テスト用の障害注入環境変数（QWEN_E2E_*）を渡すためのもの。
    const startReplacementHarness = async (
      name: string,
      crashBeforeAssistantCommit = false,
      holdPendingSiblingApproval = false,
    ): Promise<Child> => {
      const next = start(
        process.execPath,
        [
          cliBundle,
          'serve',
          '--profile',
          'hosted-harness',
          '--port',
          String(replacementHarnessPort),
          '--hostname',
          '127.0.0.1',
          '--require-auth',
          '--no-web',
          '--workspace',
          workspace,
          // The original harness keeps its broker unconditionally, so the
          // replacement must too — non-workspace failover arms read the same
          // execution store the broker feeds; replacementBrokerUrl already
          // carries the harnessOnly alias and the held-start proxy base.
          // 元の Harness は無条件に Broker を持つので、交代先も同様に持たなければならない —
          // ワークスペースなしのフェイルオーバー系も Broker が書き込む同じ実行ストアを読む。
          // replacementBrokerUrl にはすでに harnessOnly 用の別名と、保留プロキシのベース URL が反映済み。
          '--managed-runtime-broker-url',
          replacementBrokerUrl,
          `--managed-runtime-broker-token=${brokerToken}`,
        ],
        {
          env: {
            ...cleanEnvironment,
            HOME: replacementHarnessHome,
            LANG: process.env['LANG'] ?? 'C',
            LC_ALL: process.env['LC_ALL'] ?? 'C',
            QWEN_HOME: path.join(replacementHarnessHome, '.qwen'),
            QWEN_CODE_TRUSTED_FOLDERS_PATH: trustedFolders,
            QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST: capabilityDigest,
            QWEN_SERVER_TOKEN: harnessToken,
            OPENAI_API_KEY: 'fake-key',
            OPENAI_BASE_URL: fakeBaseUrl,
            OPENAI_MODEL: 'fake-model',
            QWEN_MODEL: 'fake-model',
            QWEN_RUNTIME_BROKER_TOKEN: brokerToken,
            QWEN_RUNTIME_BROKER_URL: replacementBrokerUrl,
            // A4: the replacement loses its first load attach reply once, so
            // the control plane must redrive into the now-active driver.
            // A4: 交代先は最初の load attach の応答を 1 回失う。そのためコントロールプレーンは、
            // すでに稼働中のドライバーへ再駆動（redrive）しなければならない。
            ...(approvalFault === 'load-reply-lost'
              ? { QWEN_E2E_DROP_LOAD_REPLY: session.id }
              : {}),
            // B3a: only the generation that must crash carries this flag; the
            // post-fault recovery generation must not inherit it, or it would
            // crash in the same window forever.
            // B3a: このフラグを持つのはクラッシュすべき世代だけ。障害後の回復世代がこれを引き継ぐと、
            // 同じ時間窓で永遠にクラッシュし続けてしまう。
            ...(crashBeforeAssistantCommit
              ? { QWEN_E2E_CRASH_BEFORE_ASSISTANT_COMMIT: session.id }
              : {}),
            // A3: only the generation that must crash carries this flag; it
            // holds the first sibling approval it asks (the pending sibling
            // after the decided one). The recovery generation must not inherit
            // it, or it would hold the same approval forever.
            // A3: このフラグを持つのはクラッシュすべき世代だけ。その世代は自分が最初に出す兄弟の承認
            // （決定済みの兄弟の後にある保留中の兄弟）を保留する。回復世代がこれを引き継ぐと、
            // 同じ承認を永遠に保留し続けてしまう。
            ...(holdPendingSiblingApproval
              ? { QWEN_E2E_HOLD_PENDING_SIBLING_APPROVAL: session.id }
              : {}),
          },
        },
        name,
      );
      await waitUntil(
        name,
        async () => {
          const response = await fetch(
            `http://127.0.0.1:${replacementHarnessPort}/health?deep=1`,
            { headers: { authorization: `Bearer ${harnessToken}` } },
          );
          return response.ok;
        },
        60_000,
        next,
      );
      return next;
    };
    let replacementHarness = await startReplacementHarness(
      'Replacement Hosted Harness',
      approvalFault === 'finished-before-commit',
      approvalFault === 'sibling-approval',
    );

    // 【補足】ここから回復後の検証段階。モード別の分岐:
    // approvalRecovery = 元の承認が交代先 Harness に引き継がれ、Allow/Deny/Cancel/期限切れの各決定が
    //   正しく反映され、ツールが高々 1 回だけ実行されたか（障害注入バリアの検証を含む、最大のブロック）
    // inflight = 保留されていたツール実行が交代後にちょうど 1 回だけ実行されたか
    // continuation = 途中まで流れた回答が撤回され、交代先が正しい回答で完了したか
    // modelRound = モデルラウンドの再発行とストリームの整合（B2 系）
    // それ以外（session-failover / big-output）= 2 ターン目が 1 ターン目の文脈を復元できたか
    if (approvalRecovery) {
      await waitUntil(
        'Original approval attached to replacement Harness',
        () => {
          const boot = runMysql(
            mysqlPort,
            `SELECT harness_boot_id FROM qwen_managed_agent.ma_session WHERE ${sessionFilter}`,
          );
          return boot.length > 0 && boot !== firstBootId;
        },
        120_000,
        replacementHarness,
      );
      if (approvalFault === 'load-reply-lost') {
        // The fault must actually have landed: the replacement lost its first
        // load attach reply (after its driver started). A redrive that never
        // lost a reply would prove nothing about the active-driver handoff.
        // 障害が本当に起きたことを確認する: 交代先は（ドライバー起動後に）最初の load attach の応答を
        // 失った。一度も応答を失わずに再駆動しただけでは、稼働ドライバーへの引き継ぎについて何も証明できない。
        await waitUntil(
          'Takeover load reply lost',
          () =>
            replacementHarness.log().includes('E2E dropping first load reply'),
          120_000,
          replacementHarness,
        );
      }
      const actionBeforeResponse = await fetchJson<Record<string, unknown>>(
        `${replacementSpringUrl}/v1/agents/sessions/${session.id}/actions/${originalApprovalId}`,
        { headers: tenantHeaders(tenant) },
      );
      if (
        actionBeforeResponse.id !== originalApprovalId ||
        (verificationMode !== 'expiry' &&
          actionBeforeResponse.state !== 'requested')
      ) {
        throw new Error(
          'Replacement did not preserve the original requested Action',
        );
      }
      // The replacement must hand the parked wait the deadline it already
      // had; a reset deadline would extend expiry and hide a lost clock.
      // 交代先は、保留中の待ちに元々の期限をそのまま引き継がなければならない。期限がリセットされると
      // 有効期限が延び、時計が失われたこと（バグ）が隠れてしまう。
      const optionsAfterReplacement = JSON.parse(
        runMysql(
          mysqlPort,
          `SELECT options_json FROM qwen_managed_agent.ma_session_record WHERE tenant_id=${sqlString(tenant)} AND session_id=${sqlString(session.id)} AND record_kind='ACTION' AND action_id=${sqlString(originalApprovalId!)}`,
        ),
      );
      if (
        actionBeforeResponse.created_at !==
          originalApprovalOptions!.createdAt ||
        actionBeforeResponse.expires_at !==
          originalApprovalOptions!.expiresAt ||
        optionsAfterReplacement.createdAt !==
          originalApprovalOptions!.createdAt ||
        optionsAfterReplacement.expiresAt !== originalApprovalOptions!.expiresAt
      ) {
        throw new Error(
          `Replacement reset the original approval deadline: action=${String(actionBeforeResponse.created_at)}..${String(actionBeforeResponse.expires_at)} record=${optionsAfterReplacement.createdAt}..${optionsAfterReplacement.expiresAt} saved=${originalApprovalOptions!.createdAt}..${originalApprovalOptions!.expiresAt}`,
        );
      }
      let responseOperation: Record<string, unknown> | undefined;
      if (verificationMode === 'allow' || verificationMode === 'deny') {
        const decisionUrl = `${replacementSpringUrl}/v1/agents/sessions/${session.id}/actions/${originalApprovalId}/responses`;
        const decisionHeaders = {
          'content-type': 'application/json',
          'idempotency-key': `g3-answer-${originalApprovalId}`,
          ...tenantHeaders(tenant),
        };
        const decisionBody = JSON.stringify({
          kind: 'permission',
          input_revision: originalApprovalOptions!.inputRevision,
          policy_revision: originalApprovalOptions!.policyRevision,
          option_id: verificationMode,
        });
        if (
          approvalFault === 'after-result' ||
          approvalFault === 'after-earlier-tools'
        ) {
          approvalResultHold = new Promise<void>((resolve) => {
            releaseApprovalResultHold = resolve;
          });
        }
        // C1/C2: arm the store boundary before the decision can drive the
        // approved batch to its turn.settled commit. The fault must land on
        // that terminal commit, not on an earlier record.
        // C1/C2: 決定によって承認済みバッチが turn.settled のコミットに進む前に、Store 境界の障害を
        // 装填する。障害はそれより前のレコードではなく、その終端コミットに当たらなければならない。
        if (
          approvalFault === 'terminal-reply-lost' ||
          approvalFault === 'terminal-write-failed'
        ) {
          storeFaultProxy?.armTerminal(
            session.id,
            approvalFault === 'terminal-reply-lost' ? 'drop-reply' : 'reject',
          );
        }
        if (approvalFault === 'decision-reply-lost') {
          await postAndDropReply(decisionUrl, decisionBody, decisionHeaders);
        }
        const response = await fetch(decisionUrl, {
          method: 'POST',
          headers: decisionHeaders,
          body: decisionBody,
        });
        if (response.status !== 202)
          throw new Error(
            `Original Action response returned ${response.status}: ${await response.text()}`,
          );
        responseOperation = await response.json();
        if (approvalFault === 'decision-reply-lost') {
          const operations = runMysql(
            mysqlPort,
            `SELECT COUNT(*) FROM qwen_managed_agent.ma_operation WHERE ${sessionFilter} AND operation_kind='ACTION_RESPONSE'`,
          );
          if (operations !== '1')
            throw new Error(
              `Lost decision reply produced ${operations} ACTION_RESPONSE operations, not one`,
            );
        }
        if (approvalFault === 'after-earlier-tools') {
          // The first Allow drives tool A (round 0); the model then asks approval
          // for tool B (round 1) under a NEW Action. Detect that requested Action
          // and allow it so both earlier rounds execute before the held round 2.
          // 最初の Allow でツール A（ラウンド 0）が動き、その後モデルはツール B（ラウンド 1）の承認を
          // 新しい Action で求める。その requested な Action を検出して許可し、保留されるラウンド 2 の前に
          // 先行する 2 ラウンドの両方を実行させる。
          await waitUntil(
            'Second earlier-tool approval requested',
            () => {
              const rows = runMysql(
                mysqlPort,
                `SELECT action_id, state FROM qwen_managed_agent.ma_session_record WHERE ${sessionFilter} AND record_kind='ACTION'`,
              );
              const requested = (rows ? rows.split('\n') : [])
                .map((row) => row.split('\t'))
                .filter(
                  ([id, state]) =>
                    state === 'requested' && id !== originalApprovalId,
                );
              if (requested.length === 1) {
                secondApprovalId = requested[0][0];
                return true;
              }
              return false;
            },
            120_000,
            replacementHarness,
          );
          const secondOptions = JSON.parse(
            runMysql(
              mysqlPort,
              `SELECT options_json FROM qwen_managed_agent.ma_session_record WHERE ${sessionFilter} AND record_kind='ACTION' AND action_id=${sqlString(secondApprovalId!)}`,
            ),
          );
          const secondResponse = await fetch(
            `${replacementSpringUrl}/v1/agents/sessions/${session.id}/actions/${secondApprovalId}/responses`,
            {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'idempotency-key': `g3-answer-${secondApprovalId}`,
                ...tenantHeaders(tenant),
              },
              body: JSON.stringify({
                kind: 'permission',
                input_revision: secondOptions.inputRevision,
                policy_revision: secondOptions.policyRevision,
                option_id: 'allow',
              }),
            },
          );
          if (secondResponse.status !== 202)
            throw new Error(
              `Second earlier-tool response returned ${secondResponse.status}: ${await secondResponse.text()}`,
            );
        }
      } else if (verificationMode === 'cancel') {
        const response = await fetch(
          `${replacementSpringUrl}/v1/agents/sessions/${session.id}/events`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'idempotency-key': `g3-cancel-${originalApprovalId}`,
              ...tenantHeaders(tenant),
            },
            body: JSON.stringify({
              type: 'agent.session.cancel',
              turn_id: actionBeforeResponse.turn_id,
            }),
          },
        );
        if (response.status !== 202)
          throw new Error(
            `Original Turn cancel returned ${response.status}: ${await response.text()}`,
          );
      }
      let publishedPrefixSequences: number[] = [];
      let terminalAcceptsAtBarrier = 0;
      let b3Before: B3RoundBudget | undefined;
      if (
        approvalFault === 'after-decision' ||
        approvalFault === 'after-prepare' ||
        approvalFault === 'after-result' ||
        approvalFault === 'finished-before-commit' ||
        approvalFault === 'sibling-approval' ||
        commandRewriteRecovery ||
        approvalFault === 'after-earlier-tools' ||
        approvalFault === 'cleanup-failed' ||
        approvalFault === 'terminal-reply-lost' ||
        approvalFault === 'terminal-write-failed'
      ) {
        // A5/A5a: kill the generation that holds the committed decision (or,
        // for after-result, the committed result with its model round still
        // open) so the next generation must resume the stage instead of
        // replaying the approval.
        // A5/A5a: コミット済みの決定（after-result の場合は、モデルラウンドが開いたままのコミット済み結果）
        // を持つ世代を kill する。これにより次の世代は、承認をやり直すのではなく、ステージを再開しなければ
        // ならなくなる。
        const crashedBootId = runMysql(
          mysqlPort,
          `SELECT harness_boot_id FROM qwen_managed_agent.ma_session WHERE ${sessionFilter}`,
        );
        if (approvalFault === 'after-prepare') {
          await waitUntil(
            'Approved execution prepared behind the held start',
            () => {
              const execution = runMysql(
                mysqlPort,
                'SELECT execution_state, dispatch_generation FROM qwen_managed_agent.ma_tool_execution',
              );
              return (
                execution === 'PREPARED\t0' &&
                replacementBrokerProxy?.heldPath() !== undefined
              );
            },
            120_000,
            replacementHarness,
          );
        } else if (approvalFault === 'after-result') {
          await waitUntil(
            'Approved result committed and its prefix published',
            async () => {
              const execution = runMysql(
                mysqlPort,
                'SELECT execution_state, IF(result_json IS NULL, 0, 1) FROM qwen_managed_agent.ma_tool_execution',
              );
              const heldResultRequest = (fake?.requests ?? []).some(
                ({ body }) => {
                  const messages = JSON.stringify(body['messages']);
                  return (
                    messages.includes(continuationMarker) &&
                    messages.includes('"role":"tool"')
                  );
                },
              );
              if (execution !== 'SETTLED\t1' || !heldResultRequest)
                return false;
              // The request log is written before the fake server sends its
              // response, so it alone does not prove the Harness consumed and
              // published the held prefix. Require the public feed to carry
              // it; otherwise a no-op retraction would pass vacuously.
              // リクエストログは偽サーバーが応答を送る前に書かれるので、それだけでは Harness が保留中の
              // 接頭辞を消費して公開したことの証明にならない。公開フィードに現れていることを必須にする。
              // そうしないと、何もしない撤回が空虚に合格してしまう。
              const view = await publicTranscript(
                replacementSpringUrl,
                tenant,
                session.id,
              );
              return view.text.includes(continuationPartial);
            },
            120_000,
            replacementHarness,
          );
        } else if (approvalFault === 'after-earlier-tools') {
          // Both earlier tool rounds must have committed their results and the
          // round-2 post-tool request must be held with its prefix published, so
          // the crash lands after the earlier tools but before the final output
          // commits. Recovery must then resume the saved round and cost ledger.
          // 先行する 2 つのツールラウンドが結果をコミット済みで、ラウンド 2 のツール後リクエストが接頭辞を
          // 公開したまま保留されていなければならない。これでクラッシュは「先行ツールの後、最終出力の
          // コミット前」に落ちる。回復処理は保存済みのラウンドとコスト台帳を再開しなければならない。
          await waitUntil(
            'Earlier tools settled and the later round held',
            async () => {
              const rows = runMysql(
                mysqlPort,
                'SELECT execution_state, IF(result_json IS NULL, 0, 1) FROM qwen_managed_agent.ma_tool_execution ORDER BY execution_call_id',
              );
              const execs = rows ? rows.split('\n') : [];
              if (execs.length !== 2 || execs.some((r) => r !== 'SETTLED\t1'))
                return false;
              const heldLaterRequest = (fake?.requests ?? []).some(
                ({ body }) => {
                  const messages = JSON.stringify(body['messages']);
                  return (
                    messages.includes(continuationMarker) &&
                    (messages.match(/"role":"tool"/g) ?? []).length >= 2
                  );
                },
              );
              if (!heldLaterRequest) return false;
              const view = await publicTranscript(
                replacementSpringUrl,
                tenant,
                session.id,
              );
              return view.text.includes(continuationPartial);
            },
            120_000,
            replacementHarness,
          );
          // Capture the durable round and cost ledger at the crash boundary so
          // recovery can be proven to resume them rather than restart them.
          // クラッシュ境界での永続ラウンドとコスト台帳を記録しておき、回復処理がそれらをやり直さずに
          // 再開したことを証明できるようにする。
          b3Before = b3RoundAndBudget(mysqlPort, sessionFilter);
          saveEvidence('b3-round-budget-before.json', b3Before);
        } else if (
          approvalFault === 'terminal-reply-lost' ||
          approvalFault === 'terminal-write-failed'
        ) {
          // C1/C2: wait until the terminal commit met the store boundary.
          // C1 already committed it and lost only the reply; C2 refused the
          // write, leaving the payable checkpoint without its terminal.
          // C1/C2: 終端コミットが Store 境界に到達するまで待つ。C1 ではすでにコミット済みで応答だけを
          // 失い、C2 では書き込みが拒否され、支払い可能チェックポイントに終端が欠けた状態になる。
          await waitUntil(
            'Terminal commit store fault observed',
            () => storeFaultProxy?.terminalFaulted() === true,
            120_000,
            replacementHarness,
          );
          // The barrier only arms on a confirmed 200, so this count proves
          // the terminal was committed before the crash. The replacement
          // projects it; a second store commit is not required.
          // バリアは 200 を確認したときだけ立つので、この件数は終端がクラッシュ前にコミットされたことを
          // 証明する。交代先はそれを投影すればよく、2 回目の Store コミットは必須ではない。
          terminalAcceptsAtBarrier =
            storeFaultProxy?.terminalAcceptCount() ?? 0;
        } else if (approvalFault === 'cleanup-failed') {
          // C3: the release refusal is the fault; the crash must land after
          // the control plane projected the terminal, or the dispatch scan
          // would take a RUNNING Turn over and pay the debt through that
          // path. Only a terminal Turn proves the cleanup-only retry.
          // C3: 障害は解放（release）の拒否。クラッシュはコントロールプレーンが終端を投影した後に
          // 落ちなければならない。そうでないとディスパッチのスキャンが RUNNING のターンを引き継ぎ、
          // その経路で負債を払ってしまう。終端済みのターンだけが「クリーンアップ専用の再試行」を証明する。
          await waitUntil(
            'Runtime cleanup release refused',
            () => (replacementBrokerProxy?.releaseFailureCount() ?? 0) > 0,
            120_000,
            replacementHarness,
          );
          await waitUntil(
            'Original Turn projected before the cleanup crash',
            () =>
              runMysql(
                mysqlPort,
                `SELECT status FROM qwen_managed_agent.ma_turn WHERE ${sessionFilter} ORDER BY gmt_create DESC LIMIT 1`,
              ) === 'COMPLETED',
            120_000,
            replacementHarness,
          );
        } else if (approvalFault === 'after-decision') {
          // The 202 admitted the response operation, not the decision. Wait
          // for the durable decision row and its receipt before SIGKILL.
          // 202 が受け付けたのは応答操作であって決定ではない。SIGKILL の前に、永続的な決定行と
          // その受領証が揃うのを待つ。
          await waitUntil(
            'Approval decision durably committed',
            () =>
              approvalDecisionCommitted(
                runMysql(
                  mysqlPort,
                  `SELECT state, IF(decision_receipt_id IS NULL, 0, 1), IF(decision_digest IS NULL, 0, 1) FROM qwen_managed_agent.ma_session_record WHERE ${sessionFilter} AND record_kind='ACTION' AND action_id=${sqlString(originalApprovalId!)}`,
                ),
              ),
            120_000,
            replacementHarness,
          );
        } else if (approvalFault === 'finished-before-commit') {
          // B3a: the replacement hooked the window after its post-tool stream
          // Finished marker is durable but before the assistant commit. The
          // barrier line proves the fault landed inside that window; the
          // recovery parity check below proves the next generation reissued
          // the saved request rather than compensating a committed terminal.
          // B3a: 交代先は、ツール後ストリームの Finished マーカーが永続化された後、assistant のコミットより
          // 前の時間窓にフックを仕掛けた。バリアのログ行は障害がその窓の中で起きたことを示し、後の回復
          // パリティ検査は、次の世代がコミット済みの終端を補償したのではなく保存済みリクエストを
          // 再発行したことを証明する。
          await waitUntil(
            'Finished turn held before the assistant commit',
            () =>
              replacementHarness
                .log()
                .includes('E2E holding finished turn before assistant commit'),
            120_000,
            replacementHarness,
          );
        } else if (commandRewriteRecovery) {
          await waitUntil(
            'Second rewritten command approval requested',
            () => {
              const rows = runMysql(
                mysqlPort,
                `SELECT action_id, state FROM qwen_managed_agent.ma_session_record WHERE ${sessionFilter} AND record_kind='ACTION'`,
              );
              const actions = rows
                ? rows.split('\n').map((row) => row.split('\t'))
                : [];
              return (
                actions.length === 2 &&
                actions.some(
                  ([id, state]) =>
                    id === originalApprovalId && state === 'decided',
                ) &&
                actions.some(
                  ([id, state]) =>
                    id !== originalApprovalId && state === 'requested',
                )
              );
            },
            120_000,
            replacementHarness,
          );
          const pending = runMysql(
            mysqlPort,
            `SELECT action_id FROM qwen_managed_agent.ma_session_record WHERE ${sessionFilter} AND record_kind='ACTION' AND state='requested'`,
          );
          siblingApprovalId = pending;
          siblingApprovalOptions = JSON.parse(
            runMysql(
              mysqlPort,
              `SELECT options_json FROM qwen_managed_agent.ma_session_record WHERE ${sessionFilter} AND record_kind='ACTION' AND action_id=${sqlString(pending)}`,
            ),
          ) as SavedApprovalOptions;
          const siblingPlan = readCommandRewriteResource<SavedApprovalPlan>(
            mysqlPort,
            sessionFilter,
            siblingApprovalOptions.continuationRef,
          );
          if (
            !siblingApprovalOptions.inputRef ||
            siblingPlan.commandStep?.inputRef.resourceId !==
              siblingApprovalOptions.inputRef.resourceId ||
            siblingPlan.commandStep.toolStageId ===
              originalApprovalPlan!.commandStep!.toolStageId ||
            siblingPlan.commandStep.configRevision !==
              originalApprovalPlan!.commandStep!.configRevision
          )
            throw new Error(
              'A3 second Action changed its commandStep identity or inputRef',
            );
          siblingCommandStageId = siblingPlan.commandStep.toolStageId;
          const checkpointId = runMysql(
            mysqlPort,
            `SELECT latest_checkpoint_resource_id FROM qwen_managed_agent.ma_session_head WHERE ${sessionFilter}`,
          );
          const checkpoint = readCommandRewriteResource<{
            continuation?: { phase?: string };
            approval?: { requestId?: string };
          }>(mysqlPort, sessionFilter, { resourceId: checkpointId });
          const identity = {
            runtimeSessionId: originalRuntimeSessionId!,
            harnessSessionId: session.id,
            revision: siblingPlan.commandStep.configRevision,
          };
          const evidence = collectCommandRewriteEvidence(
            mysqlPort,
            sessionFilter,
            [
              readCommandRewriteActionEvidence(
                mysqlPort,
                sessionFilter,
                originalApprovalId!,
              ),
              readCommandRewriteActionEvidence(
                mysqlPort,
                sessionFilter,
                siblingApprovalId,
              ),
            ],
            {
              phase: String(checkpoint.continuation?.phase),
              requestId: String(checkpoint.approval?.requestId),
            },
            commandRewriteReceiptDirectory(
              commandRewriteExtensionCache,
              tenant,
              boundWorkspaceId,
              originalApprovalPlan!.runtime.workspaceGeneration,
            ),
          );
          assertCommandRewriteCrashBarrier(evidence, identity);
          if (
            evidence.stages[0].toolStageId !==
            originalApprovalPlan!.commandStep!.toolStageId
          )
            throw new Error('A3 crash replaced the first toolStageId');
          saveEvidence('command-rewrite-crash-barrier.json', evidence);
        } else if (approvalFault === 'sibling-approval') {
          // A3: the replacement decided sibling[0] (Allow[0]) and now holds
          // the first approval it asks — the pending sibling[1]. The barrier
          // line proves the hook fired; the durable shape proves the crash
          // lands in the approval gap (sibling[0] decided, sibling[1] still
          // requested), not after the whole batch finished approving.
          // A3: 交代先は sibling[0] を決定し（Allow[0]）、いま自分が最初に出す承認 — 保留中の
          // sibling[1] — を保留している。バリアのログ行はフックが発火したことを示し、永続データの形は
          // クラッシュが承認の隙間（sibling[0] は決定済み、sibling[1] はまだ requested）に落ちたことを
          // 示す。バッチ全体の承認が終わった後ではない。
          await waitUntil(
            'Pending sibling approval held',
            () =>
              replacementHarness
                .log()
                .includes('E2E holding pending sibling approval'),
            120_000,
            replacementHarness,
          );
          const siblingActionRows = runMysql(
            mysqlPort,
            `SELECT action_id, state FROM qwen_managed_agent.ma_session_record WHERE ${sessionFilter} AND record_kind='ACTION' ORDER BY action_id`,
          );
          const siblingActions = siblingActionRows
            ? siblingActionRows.split('\n').map((row) => row.split('\t'))
            : [];
          const decidedSibling = siblingActions.find(
            ([id]) => id === originalApprovalId,
          );
          const pendingSibling = siblingActions.find(
            ([id]) => id !== originalApprovalId,
          );
          if (
            siblingActions.length !== 2 ||
            decidedSibling?.[1] !== 'decided' ||
            pendingSibling?.[1] !== 'requested'
          ) {
            throw new Error(
              `Sibling-approval crash did not land in the approval gap: ${siblingActionRows}`,
            );
          }
          siblingApprovalId = pendingSibling![0];
          siblingApprovalOptions = JSON.parse(
            runMysql(
              mysqlPort,
              `SELECT options_json FROM qwen_managed_agent.ma_session_record WHERE ${sessionFilter} AND record_kind='ACTION' AND action_id=${sqlString(siblingApprovalId)}`,
            ),
          );
          const siblingPlan = JSON.parse(
            runMysql(
              mysqlPort,
              `SELECT CONVERT(inline_bytes USING utf8mb4) FROM qwen_managed_agent.ma_resource WHERE tenant_id=${sqlString(tenant)} AND session_id=${sqlString(session.id)} AND resource_id=${sqlString(siblingApprovalOptions!.continuationRef.resourceId)}`,
            ),
          ) as SavedApprovalPlan;
          if (
            siblingPlan.stage !== 'approval' ||
            siblingPlan.approvalOrdinal !== 1 ||
            siblingPlan.calls?.length !== 2 ||
            siblingPlan.actionId !== siblingApprovalId
          ) {
            throw new Error(
              `Sibling-approval crash plan is not the pending second sibling: ${JSON.stringify(siblingPlan)}`,
            );
          }
          // The per-call Action ID may be null before the crash, so anchor each
          // member to the first approval's saved call identities and reject any
          // Action ID that is already present on the wrong member.
          // 呼び出しごとの Action ID はクラッシュ前には null のことがあるので、各メンバーを最初の承認で
          // 保存した呼び出し識別子に結び付け、間違ったメンバーにすでに付いている Action ID は拒否する。
          const expectedActionIds = [originalApprovalId!, siblingApprovalId!];
          for (const [
            ordinal,
            originalCall,
          ] of originalApprovalPlan!.calls.entries()) {
            const siblingCall = siblingPlan.calls[ordinal];
            if (
              !siblingCall ||
              siblingCall.runtimeCallId !== originalCall.runtimeCallId ||
              siblingCall.partIndex !== originalCall.partIndex ||
              siblingCall.prepareKey !== originalCall.prepareKey ||
              siblingCall.requestDigest !== originalCall.requestDigest ||
              (siblingCall.actionId != null &&
                siblingCall.actionId !== expectedActionIds[ordinal])
            ) {
              throw new Error(
                `Sibling-approval crash plan changed call/action binding at ordinal ${ordinal}: ${JSON.stringify(siblingCall)} != ${JSON.stringify(originalCall)}`,
              );
            }
          }
          saveEvidence('sibling-approval-barrier.json', {
            fault: approvalFault,
            decidedAction: decidedSibling,
            pendingAction: pendingSibling,
            approvalOrdinal: siblingPlan.approvalOrdinal,
            calls: siblingPlan.calls,
          });
        } else {
          // The enclosing condition lists every crash-type fault. A new one
          // added without a barrier here must fail loudly instead of
          // reaching SIGKILL with no wait at all.
          // 外側の条件はクラッシュ型の障害をすべて列挙している。ここにバリアを追加せずに新しい障害を
          // 足した場合、何も待たずに SIGKILL に進むのではなく、派手に失敗させる。
          throw new Error(
            `Unhandled approval fault barrier: ${String(approvalFault)}`,
          );
        }
        const executionAtCrash = runMysql(
          mysqlPort,
          'SELECT execution_state, dispatch_generation FROM qwen_managed_agent.ma_tool_execution',
        );
        if (
          approvalFault === 'finished-before-commit' &&
          executionAtCrash !== 'SETTLED\t1'
        ) {
          // The crash must land after the approved result settled and its
          // post-tool round reached the window, not before. Assert the durable
          // precondition from MySQL like the sibling crash arms, rather than
          // trusting the hook's log line alone.
          // クラッシュは、承認された結果が確定し、そのツール後ラウンドが時間窓に到達した後に落ちなければ
          // ならず、その前ではない。フックのログ行だけを信じず、兄弟系のクラッシュシナリオと同様に
          // MySQL から永続的な前提条件を検証する。
          throw new Error(
            `Finished-before-commit crash did not land after the approved result settled: executionAtCrash=${executionAtCrash}`,
          );
        }
        // The settled execution alone does not prove the crash landed inside
        // B3a: the post-tool round could have been held before its durable
        // Finished marker committed. Read the window from the same journal the
        // recovery reads and retain the attempt identity as evidence.
        // 実行が確定しただけでは、クラッシュが B3a の窓の中に落ちたことの証明にならない: ツール後ラウンドが
        // 永続的な Finished マーカーのコミット前に保留されていた可能性がある。回復処理が読むのと同じ
        // ジャーナルから窓を読み、試行の識別子を証拠として残す。
        const finishedWindow =
          approvalFault === 'finished-before-commit'
            ? finishedBeforeCommitWindow(
                mysqlPort,
                sessionFilter,
                runMysql(
                  mysqlPort,
                  `SELECT prompt_id FROM qwen_managed_agent.ma_turn WHERE ${sessionFilter} ORDER BY gmt_create DESC LIMIT 1`,
                ),
              )
            : undefined;
        const publishedPrefix =
          approvalFault === 'after-result' ||
          approvalFault === 'after-earlier-tools'
            ? await publicTranscript(replacementSpringUrl, tenant, session.id)
            : undefined;
        publishedPrefixSequences = (publishedPrefix?.events ?? [])
          .filter(
            (event) =>
              event.type === 'item.output_text.delta' &&
              eventText(event).includes(continuationPartial),
          )
          .map((event) => event.sequence);
        saveEvidence('approval-crash-barrier.json', {
          fault: approvalFault,
          crashedHarnessBootId: crashedBootId,
          executionAtCrash,
          finishedBeforeCommitWindow: finishedWindow,
          heldExecutionStartPath: replacementBrokerProxy?.heldPath(),
          releaseFailures: replacementBrokerProxy?.releaseFailureCount(),
          turnStatusAtCrash:
            approvalFault === 'cleanup-failed'
              ? runMysql(
                  mysqlPort,
                  `SELECT status FROM qwen_managed_agent.ma_turn WHERE ${sessionFilter} ORDER BY gmt_create DESC LIMIT 1`,
                )
              : undefined,
          terminalFault: storeFaultProxy
            ? {
                rejected: storeFaultProxy.terminalRejectCount(),
                accepted: storeFaultProxy.terminalAcceptCount(),
                acceptedAtBarrier: terminalAcceptsAtBarrier,
              }
            : undefined,
          publishedPrefix:
            approvalFault === 'after-result' ||
            approvalFault === 'after-earlier-tools'
              ? {
                  sequences: publishedPrefixSequences,
                  text: publishedPrefix?.text,
                }
              : undefined,
        });
        await crashChild(
          replacementHarness.child,
          'Replacement Hosted Harness (fault barrier)',
        );
        if (
          approvalFault === 'after-result' ||
          approvalFault === 'after-earlier-tools'
        ) {
          releaseApprovalResultHold();
          approvalResultHold = undefined;
        }
        // C1/C2's doomed generation must not land or deliver the terminal after
        // the injected fault; the replacement may, including a replayed commit
        // for C1.
        // C1/C2 で破棄される世代は、注入された障害の後に終端を着地・配送してはならない。交代先は
        // それをしてよい（C1 の場合はコミットの再生も含む）。
        if (
          approvalFault === 'terminal-reply-lost' ||
          approvalFault === 'terminal-write-failed'
        ) {
          storeFaultProxy?.allowTerminal();
        }
        if (replacementBrokerProxy) {
          if (approvalFault === 'cleanup-failed') {
            // Keep the proxy so the replacement's successful release of the
            // original identity is witnessed on the same fault boundary.
            // プロキシは残しておき、交代先が元の識別子の解放に成功したことを同じ障害境界で確認する。
            replacementBrokerProxy.allowRelease();
          } else {
            await replacementBrokerProxy.close();
            replacementBrokerProxy = undefined;
            replacementBrokerUrl = replacementSpringUrl;
          }
        }
        // The crashed generation's disk is scrapped like every replaced
        // Harness home; the fresh one must recover from MySQL alone.
        // クラッシュした世代のディスクは、交代された他の Harness の HOME と同様に破棄する。
        // 新しい世代は MySQL の情報だけから回復しなければならない（ローカルの残骸に頼らないことの検証）。
        rmSync(replacementHarnessHome, { recursive: true, force: true });
        mkdirSync(path.join(replacementHarnessHome, '.qwen'), {
          recursive: true,
        });
        writeFileSync(
          path.join(replacementHarnessHome, '.qwen', 'settings.json'),
          JSON.stringify({ ui: { enableFollowupSuggestions: false } }),
          { mode: 0o600 },
        );
        await waitUntil(
          'Post-fault writer lease expiry',
          (remainingMs) =>
            runMysql(
              mysqlPort,
              `SELECT IF(writer_lease_until IS NULL OR writer_lease_until < (${databaseEpochMillisSql}), 1, 0) FROM qwen_managed_agent.ma_session_head WHERE ${sessionFilter}`,
              remainingMs,
            ) === '1',
          10_000,
        );
        replacementHarness = await startReplacementHarness(
          'Post-fault recovery Harness',
        );
        if (approvalFault === 'cleanup-failed') {
          // C3 has no Turn left to adopt: the replacement's first contact is
          // the cleanup-only load the debt scan issues, and it must not
          // rebind the Session's turn identity. The release it performs on
          // the still-open proxy is the proof that the retry reached it.
          // C3 には引き継ぐべきターンが残っていない: 交代先が最初に受ける接触は、負債スキャンが発行する
          // クリーンアップ専用の load であり、それがセッションのターン識別子を結び直してはならない。
          // 開いたままのプロキシ上で交代先が行う解放が、再試行が届いたことの証明になる。
          await waitUntil(
            'Post-fault cleanup retry reached the replacement',
            () => (replacementBrokerProxy?.releaseSuccessCount() ?? 0) > 0,
            120_000,
            replacementHarness,
          );
        } else {
          await waitUntil(
            'Post-fault recovery Harness adopted the Session',
            () => {
              const boot = runMysql(
                mysqlPort,
                `SELECT harness_boot_id FROM qwen_managed_agent.ma_session WHERE ${sessionFilter}`,
              );
              return boot.length > 0 && boot !== crashedBootId;
            },
            120_000,
            replacementHarness,
          );
        }
      }
      if (approvalFault === 'sibling-approval' || commandRewriteRecovery) {
        // The recovery generation must re-hang the ORIGINAL pending sibling
        // Action (same ID, same deadline) and still require its own decision:
        // it must not auto-allow sibling[1] from sibling[0]'s earlier Allow,
        // nor re-ask the already-decided sibling[0]. Assert the preserved
        // identity/deadline before answering, then decide the pending sibling.
        // Read the decided sibling HERE, before answering the pending one: a
        // recovery that resumes at the wrong ordinal and re-asks sibling[0]
        // would flip it back to requested, and a post-terminal check could not
        // tell "never touched" from "re-decided" once the state reconverges.
        //
        // 日本語
        // 回復世代は元の保留中の兄弟 Action（同じ ID、同じ期限）を再び掛け直し、それ自身の決定を
        // 依然として要求しなければならない: sibling[0] の以前の Allow を流用して sibling[1] を自動許可しては
        // ならず、決定済みの sibling[0] を再び尋ねてもならない。答える前に、保持された識別子と期限を
        // 検証し、その後で保留中の兄弟を決定する。決定済みの兄弟はここ（保留中の方に答える前）で読む:
        // 誤った順番から再開して sibling[0] を再度尋ねる回復は、それを requested に戻してしまい、
        // 状態が再収束した後の終端後チェックでは「一度も触られていない」と「決定し直された」を区別できない。
        const decidedBefore = await fetchJson<Record<string, unknown>>(
          `${replacementSpringUrl}/v1/agents/sessions/${session.id}/actions/${originalApprovalId}`,
          { headers: tenantHeaders(tenant) },
        );
        if (
          decidedBefore.id !== originalApprovalId ||
          decidedBefore.state !== 'decided' ||
          decidedBefore.created_at !== originalApprovalOptions!.createdAt ||
          decidedBefore.expires_at !== originalApprovalOptions!.expiresAt
        ) {
          throw new Error(
            `Recovery re-touched the decided sibling Action/deadline: ${JSON.stringify(decidedBefore)}`,
          );
        }
        const siblingBefore = await fetchJson<Record<string, unknown>>(
          `${replacementSpringUrl}/v1/agents/sessions/${session.id}/actions/${siblingApprovalId}`,
          { headers: tenantHeaders(tenant) },
        );
        const recoveredCommandAction = commandRewriteRecovery
          ? readCommandRewriteActionEvidence(
              mysqlPort,
              sessionFilter,
              siblingApprovalId!,
            )
          : undefined;
        if (
          siblingBefore.id !== siblingApprovalId ||
          siblingBefore.state !== 'requested' ||
          siblingBefore.created_at !== siblingApprovalOptions!.createdAt ||
          siblingBefore.expires_at !== siblingApprovalOptions!.expiresAt ||
          (recoveredCommandAction &&
            (recoveredCommandAction.inputRef.resourceId !==
              siblingApprovalOptions!.inputRef?.resourceId ||
              recoveredCommandAction.command !==
                commandRewriteRewrittenSecond ||
              recoveredCommandAction.timeout !== 120000))
        ) {
          throw new Error(
            `Recovery did not preserve the pending sibling Action/deadline: ${JSON.stringify(siblingBefore)}`,
          );
        }
        const siblingResponse = await fetch(
          `${replacementSpringUrl}/v1/agents/sessions/${session.id}/actions/${siblingApprovalId}/responses`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'idempotency-key': `g3-answer-${siblingApprovalId}`,
              ...tenantHeaders(tenant),
            },
            body: JSON.stringify({
              kind: 'permission',
              input_revision: siblingApprovalOptions!.inputRevision,
              policy_revision: siblingApprovalOptions!.policyRevision,
              option_id: 'allow',
            }),
          },
        );
        if (siblingResponse.status !== 202)
          throw new Error(
            `Pending sibling response returned ${siblingResponse.status}: ${await siblingResponse.text()}`,
          );
      }
      const recovered = await waitForTerminal(
        replacementSpringUrl,
        tenant,
        session.id,
        0,
        replacementSpring,
        120_000,
      );
      const terminals = recovered.events.filter((event) => event.terminal);
      const expectedTerminal = ['allow', 'deny'].includes(verificationMode)
        ? 'turn.completed'
        : 'turn.cancelled';
      if (terminals.length !== 1 || terminals[0].type !== expectedTerminal) {
        throw new Error(
          `Original approval terminal differs: expected=${expectedTerminal} actual=${JSON.stringify(terminals)}`,
        );
      }
      verifiedOriginalTerminal = terminals[0].type;
      // A terminal is not the answer. The surviving public transcript must
      // still carry the one model response the recovered Turn produced, or
      // a compensation that only projects a terminal would pass. The
      // result-commit arm already owns the same check with its retraction
      // diagnostic, so it keeps that message.
      // 終端イベントは回答ではない。生き残った公開トランスクリプトには、回復したターンが生成した
      // モデル応答がちょうど 1 つ残っていなければならない。そうでないと、終端だけを投影する補償処理でも
      // 合格してしまう。after-result シナリオはすでに撤回の診断付きで同じ検査を持っているので、
      // そちらのメッセージを使う（ここでは除外）。
      if (
        verificationMode === 'allow' &&
        approvalFault !== 'after-result' &&
        approvalFault !== 'after-earlier-tools'
      ) {
        const transcript = await publicTranscript(
          replacementSpringUrl,
          tenant,
          session.id,
        );
        if (transcript.text !== continuationResponse)
          throw new Error(
            `Approval recovery answer differs: ${JSON.stringify(transcript.text)}`,
          );
      }
      if (
        approvalFault === 'after-result' ||
        approvalFault === 'after-earlier-tools'
      ) {
        // The reissue must retract the held prefix: only the recovered
        // answer may remain in the public transcript.
        // 再発行は保留中の接頭辞を撤回しなければならない: 公開トランスクリプトに残ってよいのは回復した回答だけ。
        const transcript = await publicTranscript(
          replacementSpringUrl,
          tenant,
          session.id,
        );
        if (transcript.text !== continuationResponse)
          throw new Error(
            `Result-commit recovery left ${JSON.stringify(transcript.text)}, not the recovered answer`,
          );
        if (
          publishedPrefixSequences.length === 0 ||
          !reconciledBetween(
            transcript.events,
            Math.min(...publishedPrefixSequences),
            Math.min(
              ...deltaSequences(transcript.events, continuationResponse),
            ),
          )
        )
          throw new Error(
            'Result-commit recovery did not reconcile the published prefix before the recovered answer',
          );
      }
      if (commandRewriteRecovery) {
        const actionCount = Number(
          runMysql(
            mysqlPort,
            `SELECT COUNT(*) FROM qwen_managed_agent.ma_session_record WHERE ${sessionFilter} AND record_kind='ACTION'`,
          ),
        );
        if (actionCount !== 2)
          throw new Error(`A3 recovery created a third Action: ${actionCount}`);
        const requestBodies = (fake?.requests ?? []).filter((request) =>
          JSON.stringify(request.body.messages).includes(continuationMarker),
        );
        const initialRequests = requestBodies.filter(
          (request) =>
            !JSON.stringify(request.body.messages).includes('"role":"tool"'),
        ).length;
        const afterResults = requestBodies.filter((request) =>
          JSON.stringify(request.body.messages).includes('"role":"tool"'),
        ).length;
        const checkpointId = runMysql(
          mysqlPort,
          `SELECT latest_checkpoint_resource_id FROM qwen_managed_agent.ma_session_head WHERE ${sessionFilter}`,
        );
        const checkpoint = readCommandRewriteResource<{
          continuation?: { phase?: string };
          approval?: { requestId?: string };
        }>(mysqlPort, sessionFilter, { resourceId: checkpointId });
        const evidence = collectCommandRewriteEvidence(
          mysqlPort,
          sessionFilter,
          [
            readCommandRewriteActionEvidence(
              mysqlPort,
              sessionFilter,
              originalApprovalId!,
            ),
            readCommandRewriteActionEvidence(
              mysqlPort,
              sessionFilter,
              siblingApprovalId!,
            ),
          ],
          {
            phase: String(checkpoint.continuation?.phase),
            requestId: String(checkpoint.approval?.requestId),
          },
          commandRewriteReceiptDirectory(
            commandRewriteExtensionCache,
            tenant,
            boundWorkspaceId,
            originalApprovalPlan!.runtime.workspaceGeneration,
          ),
          { initial: initialRequests, afterResults },
        );
        assertCommandRewriteFinalEvidence(evidence, {
          runtimeSessionId: originalRuntimeSessionId!,
          harnessSessionId: session.id,
          revision: originalApprovalPlan!.commandStep!.configRevision,
        });
        if (
          evidence.actions[0].inputRef.resourceId !==
            originalApprovalOptions!.inputRef?.resourceId ||
          evidence.actions[1].inputRef.resourceId !==
            siblingApprovalOptions!.inputRef?.resourceId ||
          evidence.stages[0].toolStageId !==
            originalApprovalPlan!.commandStep!.toolStageId ||
          evidence.stages[1].toolStageId !== siblingCommandStageId
        )
          throw new Error(
            'A3 recovery changed an Action inputRef or toolStageId',
          );
        // State alone proves a decision was committed, not which option won.
        // Read each command Allow's committed decision back and hold it to the
        // revisions the browser answered; the generic else-branch read-back is
        // arm-agnostic and must not be skipped by the command-rewrite split.
        // 状態だけでは「決定がコミットされた」ことしか分からず、どの選択肢が採用されたかは分からない。
        // 各コマンドの Allow でコミットされた決定を読み戻し、ブラウザ（クライアント）が答えたリビジョンと
        // 一致することを確認する。汎用の else 分岐での読み戻しはシナリオ非依存なので、command-rewrite
        // の分岐によってスキップされてはならない。
        for (const [actionId, options] of [
          [originalApprovalId!, originalApprovalOptions!],
          [siblingApprovalId!, siblingApprovalOptions!],
        ] as const) {
          const decisionHex = runMysql(
            mysqlPort,
            `SELECT HEX(r.inline_bytes) FROM qwen_managed_agent.ma_resource_ref rr JOIN qwen_managed_agent.ma_resource r ON r.tenant_id=rr.tenant_id AND r.session_id=rr.session_id AND r.resource_id=rr.resource_id WHERE rr.owner_kind='SESSION_RECORD' AND rr.owner_ref = ${sqlString(identityRef(session.id, 'action', actionId))} AND r.kind='managed-action-decision'`,
          );
          if (!decisionHex || decisionHex === 'NULL')
            throw new Error(`A3 command decision is unavailable: ${actionId}`);
          const decision = JSON.parse(
            Buffer.from(decisionHex, 'hex').toString('utf8'),
          ) as {
            optionId: string;
            inputRevision: number;
            policyRevision: string;
          };
          assertCommandRewriteDecision(decision, options, actionId);
        }
        saveEvidence('command-rewrite-result.json', evidence);
        approvalResultJson = JSON.stringify(
          {
            mode: verificationMode,
            fault: approvalFault,
            originalAction: originalApprovalId,
            recoveredAction: siblingApprovalId,
            toolStages: evidence.stages.map((stage) => stage.toolStageId),
            commandReceipts: evidence.receipts.length,
            terminal: expectedTerminal,
          },
          null,
          2,
        );
      } else {
        const rows = runMysql(
          mysqlPort,
          `SELECT execution_call_id, idempotency_key, binding_id, runtime_generation, runtime_session_id, execution_state, dispatch_generation, request_digest, settled_at FROM qwen_managed_agent.ma_tool_execution ORDER BY execution_call_id`,
        );
        const executions = rows
          ? rows.split('\n').map((row) => row.split('\t'))
          : [];
        const expectedExecutions =
          verificationMode === 'allow'
            ? approvalFault === 'sibling-approval' ||
              approvalFault === 'after-earlier-tools'
              ? 2
              : 1
            : 0;
        if (executions.length !== expectedExecutions)
          throw new Error(
            `Approval execution count ${executions.length} differs from ${expectedExecutions}`,
          );
        // Every approved call keeps its own original prepare key/digest and the
        // original Runtime identity, settled once. Match by prepare key so the
        // model's call order is checked, not the SQL row order; the A3 arm has
        // two siblings and B3 two earlier rounds, every other allow arm has one.
        // 承認された各呼び出しは、元の prepare key/digest と元の Runtime 識別子を保ち、1 回だけ確定する。
        // prepare key で照合することで、SQL の行順ではなくモデルの呼び出し順を検証する。A3 は兄弟 2 つ、
        // B3 は先行ラウンド 2 つ、それ以外の allow 系シナリオは 1 つ。
        if (approvalFault === 'after-earlier-tools') {
          // B3's two earlier tools live in separate rounds, so the first approval
          // plan carries only tool A. Assert both executions' Runtime identity and
          // settled-once directly; the two physical file effects give per-tool
          // evidence, and a re-run of either earlier tool reds the count above.
          // B3 の先行 2 ツールは別々のラウンドにあるので、最初の承認計画にはツール A しか含まれない。
          // 両方の実行の Runtime 識別子と「1 回だけ確定」を直接検証する。2 つの物理的なファイル副作用が
          // ツールごとの証拠になり、どちらかの先行ツールが再実行されれば上の件数検査が赤くなる。
          for (const [ordinal, execution] of executions.entries()) {
            if (
              execution[2] !== originalApprovalPlan!.runtime.bindingId ||
              execution[3] !== originalApprovalPlan!.runtime.generation ||
              execution[4] !== originalApprovalPlan!.runtime.runtimeSessionId ||
              execution[5] !== 'SETTLED' ||
              execution[6] !== '1'
            ) {
              throw new Error(
                `B3 earlier execution ${ordinal} changed its identity or re-ran: ${execution.join(',')}`,
              );
            }
          }
        } else if (verificationMode === 'allow') {
          const plan = originalApprovalPlan!;
          const settledAtByOrdinal: number[] = [];
          for (const [ordinal, call] of plan.calls.entries()) {
            const execution = executions.find(
              (row) => row[1] === call.prepareKey,
            );
            if (
              !execution ||
              execution[2] !== plan.runtime.bindingId ||
              execution[3] !== plan.runtime.generation ||
              execution[4] !== plan.runtime.runtimeSessionId ||
              execution[5] !== 'SETTLED' ||
              execution[6] !== '1' ||
              execution[7] !== call.requestDigest
            ) {
              throw new Error(
                `Replacement changed the original prepared execution identity for call ${ordinal}: ${(execution ?? []).join(',')}`,
              );
            }
            settledAtByOrdinal.push(Number(execution[8]));
          }
          // The siblings must SETTLE in plan order, not merely exist with the
          // right identities: a recovery that dispatches the batch in reverse
          // keeps every identity assertion green. settled_at is epoch millis;
          // require it non-decreasing along the plan so a reverse dispatch reds.
          // 兄弟は正しい識別子で存在するだけでなく、計画の順に確定（SETTLE）しなければならない: バッチを
          // 逆順にディスパッチする回復でも識別子の検証はすべて通ってしまう。settled_at はエポックミリ秒で、
          // 計画順に沿って単調非減少であることを要求すれば、逆順ディスパッチは赤くなる。
          for (
            let ordinal = 1;
            ordinal < settledAtByOrdinal.length;
            ordinal += 1
          ) {
            if (
              !Number.isFinite(settledAtByOrdinal[ordinal]) ||
              settledAtByOrdinal[ordinal] < settledAtByOrdinal[ordinal - 1]
            ) {
              throw new Error(
                `Replacement settled the siblings out of plan order: settledAt=${settledAtByOrdinal.join(',')}`,
              );
            }
          }
        }
        const bytes = existsSync(inflightSideEffect)
          ? readFileSync(inflightSideEffect, 'utf8')
          : '';
        if (
          verificationMode === 'allow'
            ? bytes !== inflightSideEffectContent
            : existsSync(inflightSideEffect)
        ) {
          throw new Error(
            `Approval physical file assertion failed for ${verificationMode}`,
          );
        }
        if (approvalFault === 'sibling-approval') {
          const siblingBytes = existsSync(siblingSideEffect)
            ? readFileSync(siblingSideEffect, 'utf8')
            : '';
          if (siblingBytes !== siblingSideEffectContent)
            throw new Error(
              `Sibling physical file assertion failed: ${JSON.stringify(siblingBytes)}`,
            );
        }
        if (approvalFault === 'after-earlier-tools') {
          const b3Bytes = existsSync(b3SecondSideEffect)
            ? readFileSync(b3SecondSideEffect, 'utf8')
            : '';
          if (b3Bytes !== b3SecondSideEffectContent)
            throw new Error(
              `B3 second physical file assertion failed: ${JSON.stringify(b3Bytes)}`,
            );
          // Round + cost ledger continuity: recovery must resume the saved round
          // and restore the budget snapshot / token ledger, not restart them.
          // ラウンドとコスト台帳の連続性: 回復処理は保存済みラウンドを再開し、予算スナップショットと
          // トークン台帳を復元しなければならず、やり直してはならない。
          if (!b3Before)
            throw new Error('B3 crash-boundary round/budget was not captured');
          const b3After = b3RoundAndBudget(mysqlPort, sessionFilter);
          saveEvidence('b3-round-budget-after.json', b3After);
          if (b3After.round !== b3Before.round || b3After.round < 2)
            throw new Error(
              `B3 recovery reset the logical round: before=${b3Before.round} after=${b3After.round}`,
            );
          assertB3CostContinuity(b3Before, b3After);
        }
        const actionRows = runMysql(
          mysqlPort,
          `SELECT action_id, state FROM qwen_managed_agent.ma_session_record WHERE ${sessionFilter} AND record_kind='ACTION' ORDER BY action_id`,
        );
        const expectedActionState =
          verificationMode === 'expiry'
            ? 'expired'
            : verificationMode === 'cancel'
              ? 'cancelled'
              : 'decided';
        if (approvalFault === 'sibling-approval') {
          // Both siblings end decided under their ORIGINAL Action IDs: the
          // decided one was not re-asked, the pending one earned its own Allow.
          // 両方の兄弟が元の Action ID のまま「決定済み」で終わる: 決定済みの方は再び尋ねられず、
          // 保留中の方は自分自身の Allow を得た。
          const expectedSiblingActions = [
            `${originalApprovalId}\t${expectedActionState}`,
            `${siblingApprovalId}\t${expectedActionState}`,
          ].sort();
          if (actionRows !== expectedSiblingActions.join('\n'))
            throw new Error(
              `Sibling approval identities/states differ: ${actionRows}`,
            );
        } else if (approvalFault === 'after-earlier-tools') {
          // Both earlier tools end decided under their ORIGINAL Action IDs: A by
          // the first Allow, B by the runner's second Allow. Recovery must resume
          // the saved model round, not re-ask either approval.
          // 先行 2 ツールはどちらも元の Action ID のまま決定済みで終わる: A は最初の Allow、B はランナーの
          // 2 回目の Allow による。回復処理は保存済みのモデルラウンドを再開し、どちらの承認も再び尋ねてはならない。
          const expectedB3Actions = [
            `${originalApprovalId}\t${expectedActionState}`,
            `${secondApprovalId}\t${expectedActionState}`,
          ].sort();
          if (actionRows !== expectedB3Actions.join('\n'))
            throw new Error(
              `B3 approval identities/states differ: ${actionRows}`,
            );
        } else if (
          actionRows !== `${originalApprovalId}\t${expectedActionState}`
        ) {
          throw new Error(
            `Original approval identity/state differs: ${actionRows}`,
          );
        }
        // State alone proves a decision was committed, not which option won.
        // Read the committed decision resource back for the browser-facing
        // intent, and hold it to the revision and policy the browser answered.
        // 状態だけでは決定がコミットされたことしか分からず、どの選択肢が採用されたかは分からない。
        // コミット済みの決定リソースを読み戻してブラウザ側の意図を取り出し、ブラウザが答えた
        // リビジョンとポリシーに一致することを確認する。
        const decisionOption =
          verificationMode === 'allow' || verificationMode === 'deny'
            ? JSON.parse(
                runMysql(
                  mysqlPort,
                  `SELECT CONVERT(r.inline_bytes USING utf8mb4) FROM qwen_managed_agent.ma_resource_ref rr JOIN qwen_managed_agent.ma_resource r ON r.tenant_id=rr.tenant_id AND r.session_id=rr.session_id AND r.resource_id=rr.resource_id WHERE rr.owner_kind='SESSION_RECORD' AND rr.owner_ref = ${sqlString(identityRef(session.id, 'action', originalApprovalId!))} AND r.kind='managed-action-decision'`,
                ),
              )
            : undefined;
        if (
          decisionOption &&
          (decisionOption.optionId !== verificationMode ||
            decisionOption.inputRevision !==
              originalApprovalOptions!.inputRevision ||
            decisionOption.policyRevision !==
              originalApprovalOptions!.policyRevision)
        ) {
          throw new Error(
            `Stored approval decision differs from the chosen option: ${JSON.stringify(decisionOption)}`,
          );
        }
        if (approvalFault === 'sibling-approval') {
          // The pending sibling carries its OWN Allow decision bound to its own
          // revisions — it was not auto-allowed from sibling[0]'s earlier Allow.
          // 保留中だった兄弟は、自分自身のリビジョンに結び付いた自分自身の Allow 決定を持つ —
          // sibling[0] の以前の Allow から自動許可されたのではない。
          const siblingDecision = JSON.parse(
            runMysql(
              mysqlPort,
              `SELECT CONVERT(r.inline_bytes USING utf8mb4) FROM qwen_managed_agent.ma_resource_ref rr JOIN qwen_managed_agent.ma_resource r ON r.tenant_id=rr.tenant_id AND r.session_id=rr.session_id AND r.resource_id=rr.resource_id WHERE rr.owner_kind='SESSION_RECORD' AND rr.owner_ref = ${sqlString(identityRef(session.id, 'action', siblingApprovalId!))} AND r.kind='managed-action-decision'`,
            ),
          );
          if (
            siblingDecision.optionId !== 'allow' ||
            siblingDecision.inputRevision !==
              siblingApprovalOptions!.inputRevision ||
            siblingDecision.policyRevision !==
              siblingApprovalOptions!.policyRevision
          ) {
            throw new Error(
              `Stored sibling decision differs from the chosen option: ${JSON.stringify(siblingDecision)}`,
            );
          }
          // Clause 2: the recovered final plan preserves the saved sibling
          // order and identities, and each sibling keeps its original Action
          // ID. Compare by position so a reordered or dropped sibling reds
          // here, not only in the execution count.
          // 条件 2: 回復後の最終計画は保存済みの兄弟の順序と識別子を保持し、各兄弟は元の Action ID を保つ。
          // 位置で比較するので、順序が入れ替わったり兄弟が欠けたりすれば、実行件数だけでなくここでも赤くなる。
          const finalPlan = siblingFinalPlan(
            mysqlPort,
            sessionFilter,
            originalApprovalPlan!.batchId,
          );
          const savedCalls = originalApprovalPlan!.calls;
          if (finalPlan.calls.length !== savedCalls.length)
            throw new Error(
              `Sibling recovery changed the batch size: ${finalPlan.calls.length} != ${savedCalls.length}`,
            );
          for (const [ordinal, saved] of savedCalls.entries()) {
            const recovered = finalPlan.calls[ordinal];
            if (
              recovered.runtimeCallId !== saved.runtimeCallId ||
              recovered.partIndex !== saved.partIndex ||
              recovered.prepareKey !== saved.prepareKey ||
              recovered.requestDigest !== saved.requestDigest
            ) {
              throw new Error(
                `Sibling recovery reordered or rewrote call ${ordinal}: ${JSON.stringify(recovered)} != ${JSON.stringify(saved)}`,
              );
            }
          }
          if (
            finalPlan.calls[0].actionId !== originalApprovalId ||
            finalPlan.calls[1].actionId !== siblingApprovalId
          ) {
            throw new Error(
              `Sibling recovery changed the original Action IDs: ${JSON.stringify(finalPlan.calls.map((call) => call.actionId))}`,
            );
          }
        }
        // Expiry may only close the wait at or after the deadline it was
        // given; an early terminal would mean the replacement invented one.
        // 期限切れ（expiry）が待ちを閉じてよいのは、与えられた期限の時刻以降だけ。早すぎる終端は、
        // 交代先が期限を勝手に作り出したことを意味する。
        const expiryTerminalAt =
          verificationMode === 'expiry'
            ? Number(
                runMysql(
                  mysqlPort,
                  `SELECT gmt_create FROM qwen_managed_agent.ma_public_event WHERE ${sessionFilter} AND stream_kind='SESSION' AND stream_id=X'' AND is_terminal=TRUE ORDER BY sequence_id DESC LIMIT 1`,
                ),
              )
            : undefined;
        if (
          expiryTerminalAt !== undefined &&
          (!Number.isSafeInteger(expiryTerminalAt) ||
            expiryTerminalAt < originalApprovalOptions!.expiresAt)
        ) {
          throw new Error(
            `Expiry closed before the original deadline: terminalAt=${expiryTerminalAt} expiresAt=${originalApprovalOptions!.expiresAt}`,
          );
        }
        const requestBodies = (fake?.requests ?? []).filter((request) =>
          JSON.stringify(request.body.messages).includes(continuationMarker),
        );
        const initialRequests = requestBodies.filter(
          (request) =>
            !JSON.stringify(request.body.messages).includes('"role":"tool"'),
        );
        const modelAfterResults = requestBodies.filter((request) =>
          JSON.stringify(request.body.messages).includes('"role":"tool"'),
        );
        const expectedModelsAfterResults =
          approvalFault === 'after-earlier-tools'
            ? 3
            : approvalFault === 'after-result' ||
                approvalFault === 'finished-before-commit'
              ? 2
              : ['allow', 'deny'].includes(verificationMode)
                ? 1
                : 0;
        if (
          initialRequests.length !== 1 ||
          modelAfterResults.length !== expectedModelsAfterResults
        )
          throw new Error(
            `Approval replayed inference or skipped result inference: ${initialRequests.length}+${modelAfterResults.length}`,
          );
        if (
          approvalFault === 'after-result' ||
          approvalFault === 'finished-before-commit'
        ) {
          const parity = isDeepStrictEqual(
            modelAfterResults[0]?.body,
            modelAfterResults[1]?.body,
          );
          saveEvidence('model-request-parity.json', {
            requests: modelAfterResults.map((request) => request.body),
            equal: parity,
          });
          if (!parity)
            throw new Error(
              'Result-commit recovery changed the saved model request',
            );
        }
        if (approvalFault === 'after-earlier-tools') {
          // The held round-2 request (index 1) must be reissued deep-equal by the
          // recovery generation (index 2); index 0 is the earlier round-1 request.
          // 保留されたラウンド 2 のリクエスト（index 1）は、回復世代によって深い等価（deep-equal）で
          // 再発行されていなければならない（index 2）。index 0 はそれより前のラウンド 1 のリクエスト。
          const parity = isDeepStrictEqual(
            modelAfterResults[1]?.body,
            modelAfterResults[2]?.body,
          );
          saveEvidence('model-request-parity.json', {
            requests: modelAfterResults.map((request) => request.body),
            equal: parity,
          });
          if (!parity)
            throw new Error(
              'B3 recovery changed the saved later-round model request',
            );
        }
        if (responseOperation) {
          await waitUntil(
            'Approval response command completion',
            async () => {
              const operation = await fetchJson<Record<string, unknown>>(
                `${replacementSpringUrl}/v1/agents/sessions/${session.id}/operations/${responseOperation!.id}`,
                { headers: tenantHeaders(tenant) },
              );
              if (operation.status === 'failed')
                throw new Error(
                  `Approval response operation failed: ${JSON.stringify(operation)}`,
                );
              return operation.status === 'completed';
            },
            30_000,
            replacementSpring,
          );
        }
        await waitUntil(
          'Original Runtime cleanup confirmed',
          () => {
            const state = runMysql(
              mysqlPort,
              `SELECT session_state FROM qwen_managed_agent.ma_runtime_session WHERE runtime_session_id=${sqlString(originalRuntimeSessionId!)}`,
            );
            const confirmed = runMysql(
              mysqlPort,
              `SELECT COUNT(*) FROM qwen_managed_agent.ma_session_journal_tx WHERE ${sessionFilter} AND command_id=${sqlString(`hosted-cleanup:${originalRuntimeSessionId}:${originalRuntimeSessionId}:confirmed`)}`,
            );
            return state === 'RELEASED' && confirmed === '1';
          },
          30_000,
          replacementHarness,
        );
        const runtimeAfter = runMysql(
          mysqlPort,
          `SELECT binding_id, runtime_generation, workspace_generation, session_state FROM qwen_managed_agent.ma_runtime_session WHERE runtime_session_id=${sqlString(originalRuntimeSessionId!)}`,
        ).split('\t');
        const cleanupConfirmed = Number(
          runMysql(
            mysqlPort,
            `SELECT COUNT(*) FROM qwen_managed_agent.ma_session_journal_tx WHERE ${sessionFilter} AND command_id=${sqlString(`hosted-cleanup:${originalRuntimeSessionId}:${originalRuntimeSessionId}:confirmed`)}`,
          ),
        );
        if (
          runtimeAfter[0] !== originalApprovalPlan!.runtime.bindingId ||
          runtimeAfter[1] !== originalApprovalPlan!.runtime.generation ||
          runtimeAfter[2] !==
            originalApprovalPlan!.runtime.workspaceGeneration ||
          runtimeAfter[3] !== 'RELEASED' ||
          cleanupConfirmed !== 1
        )
          throw new Error(
            `Original cleanup did not release the original Runtime: state=${runtimeAfter.join(',')} confirmed=${cleanupConfirmed}`,
          );
        if (approvalFault === 'terminal-reply-lost') {
          if (
            storeFaultProxy?.terminalFaulted() !== true ||
            terminalAcceptsAtBarrier < 1
          )
            throw new Error(
              `Terminal reply loss did not commit the terminal before recovery: barrierAccepts=${terminalAcceptsAtBarrier} observations=${storeFaultProxy?.observations().join(' | ')}`,
            );
        }
        if (approvalFault === 'terminal-write-failed') {
          if (
            (storeFaultProxy?.terminalRejectCount() ?? 0) < 1 ||
            (storeFaultProxy?.terminalAcceptCount() ?? 0) < 1
          )
            throw new Error(
              `Terminal write fault was not compensated: reject=${storeFaultProxy?.terminalRejectCount()} accept=${storeFaultProxy?.terminalAcceptCount()} observations=${storeFaultProxy?.observations().join(' | ')}`,
            );
        }
        if (approvalFault === 'cleanup-failed') {
          const failures = replacementBrokerProxy?.releaseFailureCount() ?? 0;
          const successes = replacementBrokerProxy?.releaseSuccessCount() ?? 0;
          // The debt projection is the scan's input; a confirmed cleanup
          // removes it. A surviving row here means only the Turn's own driver
          // (or an operator) could still pay it — exactly the gap this arm
          // exists to keep closed.
          // 負債の投影（debt projection）はスキャンの入力であり、確認済みのクリーンアップがそれを削除する。
          // ここで行が残っていれば、それを支払えるのはターン自身のドライバー（またはオペレーター）だけ —
          // まさにこのシナリオが塞いでおくために存在する隙間である。
          const debt = Number(
            runMysql(
              mysqlPort,
              `SELECT COUNT(*) FROM qwen_managed_agent.ma_resource_ref WHERE ${sessionFilter} AND owner_kind='HOSTED_CLEANUP'`,
            ),
          );
          if (failures < 1 || successes < 1 || debt !== 0)
            throw new Error(
              `Cleanup fault was not retried after the replacement: failures=${failures} successes=${successes} debt=${debt}`,
            );
        }
        const faultObservations = {
          releaseFailures: replacementBrokerProxy?.releaseFailureCount() ?? 0,
          releaseSuccesses: replacementBrokerProxy?.releaseSuccessCount() ?? 0,
          terminalRejects: storeFaultProxy?.terminalRejectCount() ?? 0,
          terminalAccepts: storeFaultProxy?.terminalAcceptCount() ?? 0,
          terminalAcceptsAtBarrier,
          postCrashTerminalAccepts: Math.max(
            0,
            (storeFaultProxy?.terminalAcceptCount() ?? 0) -
              terminalAcceptsAtBarrier,
          ),
        };
        originalFaultObservations = faultObservations;
        saveEvidence('approval-result.json', {
          mode: verificationMode,
          fault: approvalFault ?? null,
          faultObservations,
          sessionId: session.id,
          actionId: originalApprovalId,
          replacementActionBeforeResponse: actionBeforeResponse,
          chosenOption: decisionOption?.optionId,
          savedDeadline: {
            createdAt: originalApprovalOptions!.createdAt,
            expiresAt: originalApprovalOptions!.expiresAt,
          },
          recoveredDeadline: {
            createdAt: optionsAfterReplacement.createdAt,
            expiresAt: optionsAfterReplacement.expiresAt,
          },
          expiryTerminalAt: expiryTerminalAt ?? null,
          expectedTerminal,
          terminalCount: terminals.length,
          executions,
          physicalFileExists: existsSync(inflightSideEffect),
          physicalFileBytes: bytes,
          modelRequests: initialRequests.length + modelAfterResults.length,
          initialRequests: initialRequests.length,
          modelAfterResults: modelAfterResults.length,
          runtimeAfter,
          cleanupConfirmed,
        });
        approvalResultJson = JSON.stringify(
          {
            mode: verificationMode,
            originalAction: originalApprovalId,
            originalBatch: originalApprovalPlan!.batchId,
            originalBinding: originalApprovalPlan!.runtime.bindingId,
            executions: executions.length,
            terminal: expectedTerminal,
            cleanupConfirmed,
          },
          null,
          2,
        );
      }
    } else if (inflightFailover) {
      const recoveredTurn = await waitForTerminal(
        replacementSpringUrl,
        tenant,
        session.id,
        0,
        replacementSpring,
        30_000,
      );
      const recoveredTerminal = recoveredTurn.events.find(
        (event) => event.terminal,
      );
      const recoveredExecution = runMysql(
        mysqlPort,
        'SELECT execution_call_id, execution_state, dispatch_generation, IF(result_json IS NULL, 0, 1), runtime_session_id FROM qwen_managed_agent.ma_tool_execution',
      ).split('\t');
      const executionCount = Number(
        runMysql(
          mysqlPort,
          'SELECT COUNT(*) FROM qwen_managed_agent.ma_tool_execution',
        ),
      );
      const replacementBootId = runMysql(
        mysqlPort,
        `SELECT harness_boot_id FROM qwen_managed_agent.ma_session WHERE ${sessionFilter}`,
      );
      const replacementHead = runMysql(
        mysqlPort,
        `SELECT writer_generation, journal_revision, committed_sequence FROM qwen_managed_agent.ma_session_head WHERE ${sessionFilter}`,
      )
        .split('\t')
        .map(Number);
      const terminalCount = Number(
        runMysql(
          mysqlPort,
          `SELECT COUNT(*) FROM qwen_managed_agent.ma_public_event WHERE ${sessionFilter} AND stream_kind='SESSION' AND stream_id=X'' AND is_terminal=TRUE`,
        ),
      );
      const requests = (fake?.requests ?? []).filter(({ body }) =>
        JSON.stringify(body['messages']).includes(inflightMarker),
      );
      const initialModelRequests = requests.filter(
        ({ body }) =>
          !JSON.stringify(body['messages']).includes('"role":"tool"'),
      );
      const continuationRequests = requests.filter(({ body }) =>
        JSON.stringify(body['messages']).includes('"role":"tool"'),
      );
      const sideEffectBytes = existsSync(inflightSideEffect)
        ? readFileSync(inflightSideEffect, 'utf8')
        : '';
      if (
        recoveredTerminal?.type !== 'turn.completed' ||
        recoveredExecution.length !== 5 ||
        recoveredExecution[0] !== originalExecutionCallId ||
        recoveredExecution[1] !== 'SETTLED' ||
        // A replaced Broker bumps the re-dispatch to generation 1; a live
        // Broker re-dispatches on the generation it already owned (0 or 1).
        // Broker が交代した場合は再ディスパッチの世代が 1 に上がる。生きている Broker は、自分が
        // すでに所有していた世代（0 か 1）で再ディスパッチする。
        (harnessOnly
          ? !(recoveredExecution[2] === '0' || recoveredExecution[2] === '1')
          : Number(recoveredExecution[2]) !== 1) ||
        // Under --harness-only the surviving Spring, Broker and durable
        // Worker keep serving the same runtime session; re-provisioning
        // would redefine the arm as a kill-both.
        // --harness-only では、生き残った Spring・Broker・永続 Worker が同じ Runtime セッションを
        // 提供し続ける。再プロビジョニングすると、このシナリオが「両方 kill」に変わってしまう。
        (harnessOnly && recoveredExecution[4] !== originalRuntimeSessionId) ||
        // The equality above cannot fail (the column settles at INSERT):
        // "kept serving" is witnessed by the row's own liveness moving.
        // 上の等価比較は失敗しようがない（列は INSERT 時に確定する）。「提供し続けた」ことは、
        // その行自身の生存指標（ハートビート）が進んだことで確認する。
        (harnessOnly &&
          !(
            firstRuntimeHeartbeat !== undefined &&
            (runtimeSessionHeartbeat(recoveredExecution[4])[1] >
              firstRuntimeHeartbeat[1] ||
              runtimeSessionHeartbeat(recoveredExecution[4])[0] >
                firstRuntimeHeartbeat[0])
          )) ||
        recoveredExecution[3] !== '1' ||
        executionCount !== 1 ||
        replacementBootId.length === 0 ||
        replacementBootId === firstBootId ||
        replacementHead.length !== 3 ||
        replacementHead[0] <= firstHead[0] ||
        replacementHead[1] <= firstHead[1] ||
        replacementHead[2] <= firstHead[2] ||
        terminalCount !== 1 ||
        initialModelRequests.length !== 1 ||
        continuationRequests.length !== 1 ||
        sideEffectBytes !== inflightSideEffectContent
      ) {
        throw new Error(
          `In-flight failover audit failed: terminal=${recoveredTerminal?.type ?? 'missing'} terminalData=${JSON.stringify(recoveredTerminal?.data)} execution=${recoveredExecution.join(',')} rows=${executionCount} boot=${firstBootId}->${replacementBootId} head=${firstHead.join(',')}->${replacementHead.join(',')} terminals=${terminalCount} model=${initialModelRequests.length}+${continuationRequests.length} sideEffect=${JSON.stringify(sideEffectBytes)}`,
        );
      }

      resultJson = JSON.stringify(
        {
          sessionId: session.id,
          executionCallId: originalExecutionCallId,
          executionState: recoveredExecution[1],
          dispatchGeneration: Number(recoveredExecution[2]),
          firstHarnessBootId: firstBootId,
          replacementHarnessBootId: replacementBootId,
          writerGeneration: `${firstHead[0]} -> ${replacementHead[0]}`,
          journalRevision: `${firstHead[1]} -> ${replacementHead[1]}`,
          committedSequence: `${firstHead[2]} -> ${replacementHead[2]}`,
          promptReplayed: false,
          physicalToolExecutions: 1,
          terminalTurns: terminalCount,
          oldHarnessDiskDeleted: !existsSync(harnessHome),
        },
        null,
        2,
      );
    } else if (continuationFailover) {
      await waitForTerminal(
        replacementSpringUrl,
        tenant,
        session.id,
        0,
        replacementSpring,
        120_000,
      );
      const finalEvents = await fetchJson<PublicList<PublicEvent>>(
        `${replacementSpringUrl}/v1/agents/sessions/${session.id}/events?after=0&limit=100`,
        { headers: tenantHeaders(tenant) },
      );
      const recoveredTerminal = finalEvents.data.find(
        (event) => event.terminal,
      );
      const textDeltas = finalEvents.data.filter(
        (event) => event.type === 'item.output_text.delta',
      );
      const visibleText = textDeltas.map((event) => eventText(event)).join('');
      const recoveredExecution = runMysql(
        mysqlPort,
        'SELECT execution_call_id, execution_state, dispatch_generation, IF(result_json IS NULL, 0, 1), runtime_session_id FROM qwen_managed_agent.ma_tool_execution',
      ).split('\t');
      const executionCount = Number(
        runMysql(
          mysqlPort,
          'SELECT COUNT(*) FROM qwen_managed_agent.ma_tool_execution',
        ),
      );
      const replacementBootId = runMysql(
        mysqlPort,
        `SELECT harness_boot_id FROM qwen_managed_agent.ma_session WHERE ${sessionFilter}`,
      );
      const terminalCount = Number(
        runMysql(
          mysqlPort,
          `SELECT COUNT(*) FROM qwen_managed_agent.ma_public_event WHERE ${sessionFilter} AND stream_kind='SESSION' AND stream_id=X'' AND is_terminal=TRUE`,
        ),
      );
      const requests = (fake?.requests ?? []).filter(({ body }) =>
        JSON.stringify(body['messages']).includes(continuationMarker),
      );
      const originalAndReplacementRequests = requests.filter(({ body }) =>
        JSON.stringify(body['messages']).includes('"role":"tool"'),
      );
      if (
        originalAndReplacementRequests.length === 2 &&
        !isDeepStrictEqual(
          originalAndReplacementRequests[0].body,
          originalAndReplacementRequests[1].body,
        )
      ) {
        throw new Error(
          'The replacement model request does not equal the original effective request',
        );
      }
      saveEvidence('model-request-parity.json', {
        requests: originalAndReplacementRequests.map((request) => request.body),
        equal:
          originalAndReplacementRequests.length === 2 &&
          isDeepStrictEqual(
            originalAndReplacementRequests[0].body,
            originalAndReplacementRequests[1].body,
          ),
      });

      const initialModelRequests = requests.filter(
        ({ body }) =>
          !JSON.stringify(body['messages']).includes('"role":"tool"'),
      );
      const continuationRequests = requests.filter(({ body }) =>
        JSON.stringify(body['messages']).includes('"role":"tool"'),
      );
      const sideEffectBytes = existsSync(inflightSideEffect)
        ? readFileSync(inflightSideEffect, 'utf8')
        : '';
      if (
        recoveredTerminal?.type !== 'turn.completed' ||
        visibleText !== continuationResponse ||
        visibleText.includes(continuationPartial) ||
        recoveredExecution.length !== 5 ||
        recoveredExecution[0] !== originalExecutionCallId ||
        recoveredExecution[1] !== 'SETTLED' ||
        // See the in-flight arm: a live Broker keeps the generation it owns.
        // in-flight シナリオと同じ: 生きている Broker は自分が所有する世代を保つ。
        (harnessOnly
          ? !(recoveredExecution[2] === '0' || recoveredExecution[2] === '1')
          : Number(recoveredExecution[2]) !== 1) ||
        // See the in-flight arm: the surviving owner keeps the durable
        // runtime session; a new Worker is a kill-both in disguise.
        // in-flight シナリオと同じ: 生き残った所有者は永続 Runtime セッションを保つ。
        // 新しい Worker が現れたら、それは「両方 kill」が姿を変えたものである。
        (harnessOnly && recoveredExecution[4] !== originalRuntimeSessionId) ||
        (harnessOnly &&
          !(
            firstRuntimeHeartbeat !== undefined &&
            (runtimeSessionHeartbeat(recoveredExecution[4])[1] >
              firstRuntimeHeartbeat[1] ||
              runtimeSessionHeartbeat(recoveredExecution[4])[0] >
                firstRuntimeHeartbeat[0])
          )) ||
        recoveredExecution[3] !== '1' ||
        executionCount !== 1 ||
        replacementBootId.length === 0 ||
        replacementBootId === firstBootId ||
        terminalCount !== 1 ||
        initialModelRequests.length !== 1 ||
        continuationRequests.length !== 2 ||
        sideEffectBytes !== inflightSideEffectContent
      ) {
        throw new Error(
          `Continuation failover audit failed: terminal=${recoveredTerminal?.type ?? 'missing'} text=${JSON.stringify(visibleText)} deltas=${JSON.stringify(textDeltas)} execution=${recoveredExecution.join(',')} rows=${executionCount} boot=${firstBootId}->${replacementBootId} terminals=${terminalCount} model=${initialModelRequests.length}+${continuationRequests.length} sideEffect=${JSON.stringify(sideEffectBytes)}`,
        );
      }
      resultJson = JSON.stringify(
        {
          sessionId: session.id,
          executionCallId: originalExecutionCallId,
          firstHarnessBootId: firstBootId,
          replacementHarnessBootId: replacementBootId,
          promptReplayed: initialModelRequests.length !== 1,
          physicalToolExecutions: executionCount,
          continuationModelRequests: continuationRequests.length,
          visibleText,
          terminalTurns: terminalCount,
          // The frozen-owner arm keeps the home on purpose (the wake
          // needs it), so one key cannot mean both arms' intent.
          // 凍結所有者シナリオは意図的に HOME を残す（起床に必要）ので、1 つのキーで両方の
          // シナリオの意図を表すことはできない（だからキーを 2 つに分けている）。
          oldHarnessDiskDeleted: !freeze && !existsSync(harnessHome),
          harnessHomeRetainedForWake: freeze && existsSync(harnessHome),
        },
        null,
        2,
      );

      if (freeze) {
        // Wake the frozen Harness only after the replacement finished: the
        // journal writer fence the takeover installed must hold against a
        // very alive former writer. The Turn is terminal by now, so nothing
        // but a fencing defect could mutate the binding or the journal. The
        // resumed Harness still needs its home, so it must exist too.
        // 凍結した Harness を起こすのは交代先が終わった後だけ: 引き継ぎ時に設置されたジャーナル
        // 書き込み側の締め出し（fence）は、完全に生きている旧書き込み側に対しても効かなければならない。
        // この時点でターンは終端済みなので、締め出しの欠陥以外にバインディングやジャーナルを変更する
        // ものはない。再開した Harness にはまだ HOME が必要なので、それも存在していなければならない。
        if (!existsSync(harnessHome)) {
          throw new Error(
            'Frozen owner arm lost the Harness home the wake depends on',
          );
        }
        const headBeforeWake = runMysql(
          mysqlPort,
          `SELECT writer_generation, journal_revision, committed_sequence FROM qwen_managed_agent.ma_session_head WHERE ${sessionFilter}`,
        );
        // The rest of the wake block proves the fence holds; this line
        // proves there IS a fence: the head must sit on the replacement's
        // writer generation, past the frozen owner's.
        // 起床ブロックの残りは締め出しが「効く」ことを証明し、この行は締め出しが「存在する」ことを
        // 証明する: ヘッドは凍結所有者の世代を越えて、交代先の書き込み世代になっていなければならない。
        if (Number(headBeforeWake.split('\t')[0]) <= firstHead[0]) {
          throw new Error(
            `The takeover did not advance the journal head past the frozen owner's writer generation: head=${headBeforeWake} first=${firstHead.join(',')}`,
          );
        }
        const oldGenerationTxBeforeWake = runMysql(
          mysqlPort,
          `SELECT COUNT(*) FROM qwen_managed_agent.ma_session_journal_tx WHERE ${sessionFilter} AND writer_generation < (SELECT writer_generation FROM qwen_managed_agent.ma_session_head WHERE ${sessionFilter})`,
        );
        // Non-vacuity, proven live rather than by signal-existence: the
        // frozen Harness must stop answering /health now and answer it
        // again after SIGCONT, or the wake never happened and every
        // fencing assertion below reports against nothing.
        // 非空虚性を、シグナルが存在するかではなく実際の挙動で証明する: 凍結した Harness は今は
        // /health に答えず、SIGCONT 後には再び答えなければならない。そうでなければ起床は起きておらず、
        // 以下の締め出し検証はすべて「何もないもの」に対して報告していることになる。
        const frozenSilent = await fetch(
          `http://127.0.0.1:${harnessPort}/health`,
          {
            headers: { authorization: `Bearer ${harnessToken}` },
            signal: AbortSignal.timeout(1_000),
          },
        ).then(
          () => false,
          () => true,
        );
        if (!frozenSilent) {
          throw new Error(
            'Frozen Harness still answers /health before SIGCONT; the freeze did not take effect',
          );
        }
        if (!processTreeExists(harness.child)) {
          throw new Error(
            'Frozen Harness did not survive the freeze: the fencing proof below would be vacuous',
          );
        }
        signalProcessTree(harness.child, 'SIGCONT');
        let resumed = false;
        for (let attempt = 0; attempt < 10 && !resumed; attempt += 1) {
          resumed = await fetch(`http://127.0.0.1:${harnessPort}/health`, {
            headers: { authorization: `Bearer ${harnessToken}` },
            signal: AbortSignal.timeout(1_000),
          }).then(
            (response) => response.ok,
            () => false,
          );
          if (!resumed)
            await new Promise((resolve) => setTimeout(resolve, 200));
        }
        if (!resumed) {
          throw new Error(
            'Frozen Harness never resumed /health after SIGCONT; the wake never happened and the fencing assertions would be vacuous',
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 5_000));
        const headAfterWake = runMysql(
          mysqlPort,
          `SELECT writer_generation, journal_revision, committed_sequence FROM qwen_managed_agent.ma_session_head WHERE ${sessionFilter}`,
        );
        const bootAfterWake = runMysql(
          mysqlPort,
          `SELECT harness_boot_id FROM qwen_managed_agent.ma_session WHERE ${sessionFilter}`,
        );
        // The fencing claim the exit check words: no transaction out of
        // the old writer generation after it wakes. Lease renewal touches
        // writer_lease_until only, so the head's revision moves with real
        // commits; identity, not revision, is what a fencing proof may
        // freeze on.
        // 終了チェックが言葉にしている締め出しの主張: 起床後、古い書き込み世代からのトランザクションは
        // 1 件もない。リース更新は writer_lease_until だけを触るので、ヘッドのリビジョンは本物のコミットに
        // 応じて動く。締め出しの証明が固定値として扱ってよいのはリビジョンではなく識別子（世代）である。
        const oldGenerationTxAfterWake = runMysql(
          mysqlPort,
          `SELECT COUNT(*) FROM qwen_managed_agent.ma_session_journal_tx WHERE ${sessionFilter} AND writer_generation < (SELECT writer_generation FROM qwen_managed_agent.ma_session_head WHERE ${sessionFilter})`,
        );
        const awakeEvents = await fetchJson<PublicList<PublicEvent>>(
          `${replacementSpringUrl}/v1/agents/sessions/${session.id}/events?after=0&limit=100`,
          { headers: tenantHeaders(tenant) },
        );
        const awakeText = awakeEvents.data
          .filter((event) => event.type === 'item.output_text.delta')
          .map((event) => eventText(event))
          .join('');
        const awakeTerminalCount = Number(
          runMysql(
            mysqlPort,
            `SELECT COUNT(*) FROM qwen_managed_agent.ma_public_event WHERE ${sessionFilter} AND stream_kind='SESSION' AND stream_id=X'' AND is_terminal=TRUE`,
          ),
        );
        if (
          headAfterWake.split('\t')[0] !== headBeforeWake.split('\t')[0] ||
          oldGenerationTxAfterWake !== oldGenerationTxBeforeWake ||
          bootAfterWake !== replacementBootId ||
          awakeText !== visibleText ||
          awakeTerminalCount !== terminalCount
        ) {
          throw new Error(
            `Frozen former Harness mutated the takeover after waking: head=${headBeforeWake}->${headAfterWake} oldWriterTx=${oldGenerationTxBeforeWake}->${oldGenerationTxAfterWake} boot=${replacementBootId}->${bootAfterWake} text=${JSON.stringify(visibleText)}->${JSON.stringify(awakeText)} terminals=${terminalCount}->${awakeTerminalCount}`,
          );
        }
        fencedWriterJson = JSON.stringify(
          {
            fencedFormerWriter: true,
            journalHead: headAfterWake,
            oldGenerationTx: oldGenerationTxAfterWake,
            harnessBootId: bootAfterWake,
            visibleText: awakeText,
          },
          null,
          2,
        );
      }
    } else if (modelRoundFailover) {
      const terminalRows = () =>
        Number(
          runMysql(
            mysqlPort,
            `SELECT COUNT(*) FROM qwen_managed_agent.ma_public_event WHERE ${sessionFilter} AND stream_kind='SESSION' AND stream_id=X'' AND is_terminal=TRUE`,
          ),
        );
      const currentBoot = () =>
        runMysql(
          mysqlPort,
          `SELECT harness_boot_id FROM qwen_managed_agent.ma_session WHERE ${sessionFilter}`,
        );
      const currentHead = () =>
        runMysql(
          mysqlPort,
          `SELECT writer_generation, journal_revision, committed_sequence FROM qwen_managed_agent.ma_session_head WHERE ${sessionFilter}`,
        )
          .split('\t')
          .map(Number);
      const boots = [firstBootId];
      const heads = [firstHead];
      let retractedBeforeNewDeltas = true;
      let previousPrefixSequence = firstPrefixSequence;
      // The terminal wait watches the live control plane and the Harness
      // generation finishing the round, so either one's death fails it at
      // once.
      // 終端の待機は、生きているコントロールプレーンと、ラウンドを完了させる Harness の世代の両方を
      // 監視するので、どちらかが死ねば即座に失敗する。
      let finishingHarness = replacementHarness;
      if (harnessOnly) {
        // Generation two reissues the saved request: by the time its own
        // prefix is public, generation one's must already be retracted.
        // 第 2 世代は保存済みリクエストを再発行する: 自分の接頭辞が公開される時点で、
        // 第 1 世代の接頭辞はすでに撤回されていなければならない。
        await waitUntil(
          'Second generation partial text',
          async () =>
            (
              await publicTranscript(replacementSpringUrl, tenant, session.id)
            ).text.includes(modelRoundPartials[1]),
          120_000,
          replacementHarness,
        );
        const secondView = await publicTranscript(
          replacementSpringUrl,
          tenant,
          session.id,
        );
        const secondPrefixSequence = Math.min(
          ...deltaSequences(secondView.events, modelRoundPartials[1]),
        );
        retractedBeforeNewDeltas =
          secondView.text === modelRoundPartials[1] &&
          reconciledBetween(
            secondView.events,
            previousPrefixSequence,
            secondPrefixSequence,
          );
        previousPrefixSequence = secondPrefixSequence;
        b2SecondPrefixSequence = secondPrefixSequence;
        boots.push(currentBoot());
        heads.push(currentHead());
        await crashChild(
          replacementHarness.child,
          'Replacement Hosted Harness',
        );
        advanceModelRound();
        // The second generation's disk is scrapped like the first one's.
        // 第 2 世代のディスクも第 1 世代と同様に破棄する。
        rmSync(replacementHarnessHome, { recursive: true, force: true });
        mkdirSync(path.join(replacementHarnessHome, '.qwen'), {
          recursive: true,
        });
        writeFileSync(
          path.join(replacementHarnessHome, '.qwen', 'settings.json'),
          JSON.stringify({ ui: { enableFollowupSuggestions: false } }),
          { mode: 0o600 },
        );
        await waitUntil(
          'Second generation writer lease expiry',
          (remainingMs) =>
            runMysql(
              mysqlPort,
              `SELECT IF(writer_lease_until IS NULL OR writer_lease_until < (${databaseEpochMillisSql}), 1, 0) FROM qwen_managed_agent.ma_session_head WHERE ${sessionFilter}`,
              remainingMs,
            ) === '1',
          10_000,
        );
        finishingHarness = await startReplacementHarness(
          'Third Hosted Harness',
        );
      }
      await waitForTerminal(
        replacementSpringUrl,
        tenant,
        session.id,
        0,
        [replacementSpring, finishingHarness],
        120_000,
      );
      const recovered = await publicTranscript(
        replacementSpringUrl,
        tenant,
        session.id,
      );
      boots.push(currentBoot());
      heads.push(currentHead());
      retractedBeforeNewDeltas &&= reconciledBetween(
        recovered.events,
        previousPrefixSequence,
        Math.min(...deltaSequences(recovered.events, modelRoundResponse)),
      );
      // Streaming requests only: the original round and one reissue per
      // replaced generation, each the same saved request.
      // ストリーミングリクエストだけを数える: 元のラウンドと、交代した世代ごとに 1 回の再発行。
      // いずれも同じ保存済みリクエストである。
      const roundRequests = (fake?.requests ?? []).filter(({ body }) => {
        const messages = JSON.stringify(body['messages']);
        return (
          body['stream'] === true &&
          messages.includes(modelRoundMarker) &&
          !messages.includes(modelRoundNextMarker)
        );
      });
      const executionCount = Number(
        runMysql(
          mysqlPort,
          'SELECT COUNT(*) FROM qwen_managed_agent.ma_tool_execution',
        ),
      );
      const turnCount = Number(
        runMysql(
          mysqlPort,
          `SELECT COUNT(*) FROM qwen_managed_agent.ma_turn WHERE ${sessionFilter}`,
        ),
      );
      // B1: the replacement reissues the model request but must not admit
      // the prompt again. One journal transaction under the Harness prompt
      // id proves one admission and one user record; the admission resource
      // is published once by that same original command. The Turn's public
      // id and the prompt id are generated independently, so the journal is
      // keyed by the latter.
      // B1: 交代先はモデルリクエストを再発行するが、プロンプトを再び受け付けてはならない。Harness の
      // prompt id の下にジャーナルトランザクションが 1 件あれば、受付 1 回・user レコード 1 件の証明になる。
      // 受付リソースは同じ元のコマンドによって 1 回だけ公開される。ターンの公開 id と prompt id は
      // 独立に生成されるので、ジャーナルは後者（prompt id）をキーにして調べる。
      const firstPromptId = runMysql(
        mysqlPort,
        `SELECT prompt_id FROM qwen_managed_agent.ma_turn WHERE ${sessionFilter} ORDER BY gmt_create LIMIT 1`,
      );
      const admissionCount = Number(
        runMysql(
          mysqlPort,
          `SELECT COUNT(*) FROM qwen_managed_agent.ma_session_journal_tx WHERE ${sessionFilter} AND command_id=${sqlString(firstPromptId)}`,
        ),
      );
      const admissionResources = Number(
        runMysql(
          mysqlPort,
          `SELECT COUNT(*) FROM qwen_managed_agent.ma_resource WHERE ${sessionFilter} AND kind='managed-admission'`,
        ),
      );
      // B2: attempt identities are checked BEFORE the shared audit — a reused
      // attemptId collides the journal command ids, dedups the later
      // generations' attempts and breaks recovery routing itself; naming the
      // identity root cause first keeps the diagnosis specific.
      // B2: 試行（attempt）の識別子は共通の監査より「前に」検査する — attemptId が再利用されると
      // ジャーナルのコマンド id が衝突し、後の世代の試行が重複排除され、回復の振り分け自体が壊れる。
      // 識別子という根本原因を先に名指しすることで、診断が具体的になる。
      if (harnessOnly) {
        const b2Attempts = b2ModelAttempts(
          mysqlPort,
          sessionFilter,
          firstPromptId,
        );
        b2AttemptIds = [
          ...new Set(b2Attempts.map((attempt) => attempt.attemptId)),
        ];
        if (b2AttemptIds.length !== modelRoundPartials.length + 1)
          throw new Error(
            `B2 attempt identities: expected ${modelRoundPartials.length + 1} distinct attempts, got ${b2AttemptIds.length}: ${b2Attempts.map((attempt) => `${attempt.attemptId}:${attempt.state}`).join(',')}`,
          );
      }
      if (
        recovered.terminals.length !== 1 ||
        recovered.terminals[0].type !== 'turn.completed' ||
        recovered.text !== modelRoundResponse ||
        !retractedBeforeNewDeltas ||
        terminalRows() !== 1 ||
        roundRequests.length !== modelRoundPartials.length + 1 ||
        roundRequests.some(
          (request) => !isDeepStrictEqual(request.body, roundRequests[0].body),
        ) ||
        executionCount !== 0 ||
        turnCount !== 1 ||
        admissionCount !== 1 ||
        admissionResources !== 1 ||
        boots.some((boot) => boot.length === 0) ||
        new Set(boots).size !== boots.length ||
        // Writer generation, journal revision and committed sequence all
        // advance across each takeover. The negated form also fails a
        // missing column or a NULL, which read as undefined or NaN.
        // 書き込み世代、ジャーナルのリビジョン、コミット済み sequence はいずれも引き継ぎのたびに進む。
        // 否定形（!(a > b)）で書いているので、列の欠落や NULL（undefined や NaN として読まれる）でも失敗する。
        heads.some(
          (head, index) =>
            index > 0 &&
            ![0, 1, 2].every(
              (column) => head[column] > heads[index - 1][column],
            ),
        )
      ) {
        throw new Error(
          `Model-round failover audit failed: terminals=${JSON.stringify(recovered.terminals)} text=${JSON.stringify(recovered.text)} retractedBeforeNewDeltas=${retractedBeforeNewDeltas} terminalRows=${terminalRows()} roundRequests=${roundRequests.length} equalRequests=${roundRequests.every((request) => isDeepStrictEqual(request.body, roundRequests[0]?.body))} executions=${executionCount} turns=${turnCount} admissions=${admissionCount} admissionResources=${admissionResources} boots=${boots.join('->')} heads=${heads.map((head) => head.join(',')).join('->')}`,
        );
      }

      if (harnessOnly) {
        // B2: the live SSE view captured across both crashes (drained past the
        // terminal so a double projection is observed) and a Last-Event-ID: 0
        // replay; the shared view audit owns the identity/blanking/terminal
        // assertions so behavioural tests execute them.
        // B2: 2 回のクラッシュをまたいで記録したライブ SSE ビュー（二重投影を観測するため終端の後まで
        // 排出済み）と、Last-Event-ID: 0 での再生。識別子・空白化・終端の検証は共通のビュー監査
        // （assertB2StreamViews）が持ち、振る舞いテストからも実行される。
        if (!b2LiveCapture)
          throw new Error('B2 live SSE capture was not started');
        const b2Live = await b2LiveCapture;
        const b2Replay = await readPublicSse(replacementSpringUrl, session.id, {
          tenantId: tenant,
          lastEventId: '0',
          until: (events) => events.some((event) => event.terminal),
          timeoutMs: 60_000,
        });
        const b2Views = assertB2StreamViews({
          live: b2Live.events,
          reload: recovered.events,
          replay: b2Replay.events,
          partials: modelRoundPartials,
          answer: modelRoundResponse,
          firstPrefixSequence,
          secondPrefixSequence: b2SecondPrefixSequence,
          originalTurnId: recovered.terminals[0]?.turn_id ?? undefined,
        });
        writeEvidenceFile(modelRoundEvidenceDirectory, 'b2-identities.json', {
          attemptIds: b2AttemptIds,
          live: {
            partial1: b2Views.livePartial1,
            partial2: b2Views.livePartial2,
            answer: b2Views.liveAnswer,
            frames: b2Live.events.length,
            lastId: b2Live.lastId,
          },
          reloadAnswer: b2Views.reloadAnswer,
          replay: {
            answer: b2Views.replayAnswer,
            frames: b2Replay.events.length,
          },
        });
      }

      if (frozenControlPlane) {
        // Q2's binding half: the former control plane is alive, its claim
        // expired and its Session binding was moved by the replacement. On
        // wake it must still hold its stale claim in memory and try it —
        // and nothing it tries may move the binding, the Turn, the public
        // feed or the journal.
        // Q2 のバインディング側: 旧コントロールプレーンは生きているが、その claim は期限切れで、セッションの
        // バインディングは交代先に移されている。起床後も旧側はメモリ上に古い claim を保持してそれを試みるはずで、
        // その試みのどれも、バインディング・ターン・公開フィード・ジャーナルを動かしてはならない。
        // 【補足】fencedState() は関連テーブルの状態をまとめてスナップショットする。起床前後で
        // 完全一致（isDeepStrictEqual）することを確認して「何も変わっていない」を証明する。
        const fencedProbes = 7;
        const fencedState = (timeoutMs = fencedProbes * 10_000) => {
          // The probes are synchronous, so waitUntil cannot cut one short: a
          // budgeted call splits its budget over them (runMysql still gives
          // each at least 2 s), and a one-shot call keeps 10 s per probe.
          // 確認クエリは同期実行なので waitUntil は途中で打ち切れない: 予算付きの呼び出しは予算を
          // 各クエリに分配し（それでも runMysql は各 2 秒以上を確保する）、単発の呼び出しは 1 クエリ 10 秒を保つ。
          const probeMs = Math.max(1, Math.floor(timeoutMs / fencedProbes));
          return {
            session: runMysql(
              mysqlPort,
              `SELECT harness_boot_id, harness_event_epoch, harness_last_event_id, status FROM qwen_managed_agent.ma_session WHERE ${sessionFilter}`,
              probeMs,
            ),
            turns: runMysql(
              mysqlPort,
              `SELECT turn_id, status, version, dispatch_owner, dispatch_lease_until, retry_count, is_submission_attempted, harness_event_epoch, harness_last_event_id, error_code FROM qwen_managed_agent.ma_turn WHERE ${sessionFilter} ORDER BY turn_id`,
              probeMs,
            ),
            // Row by row: a retraction rewrites delta payloads and identities
            // in place, which no count or maximum would notice.
            // 1 行ずつ比較する: 撤回は delta のペイロードと識別子をその場で書き換えるので、件数や最大値では気付けない。
            events: runMysql(
              mysqlPort,
              `SELECT stream_kind, HEX(stream_id), sequence_id, event_type, is_terminal, HEX(source_key), SHA2(data_json, 256), HEX(item_id), HEX(content_part_id), SHA2(text, 256), state FROM qwen_managed_agent.ma_public_event WHERE ${sessionFilter} ORDER BY stream_kind, stream_id, sequence_id`,
              probeMs,
            ),
            // Every Spring also sweeps expired operation claims on a timer, so
            // the woken one writes ma_operation too; none of it may land here.
            // どの Spring もタイマーで期限切れの操作 claim を掃除するので、起こされた側も ma_operation に
            // 書き込む。そのどれもこのセッションの行に着地してはならない。
            operations: runMysql(
              mysqlPort,
              `SELECT HEX(operation_ref), operation_kind, state, phase, delivery_state, claim_owner FROM qwen_managed_agent.ma_operation WHERE ${sessionFilter} ORDER BY 1`,
              probeMs,
            ),
            // The head's state, writer, checkpoint and recovery columns. Its
            // lease, activation and revision columns move with every
            // activation renewal the live writer journals.
            // ヘッドの状態・書き込み側・チェックポイント・回復の各列。リース・アクティベーション・
            // リビジョンの列は、生きている書き込み側がジャーナルに記録するアクティベーション更新のたびに動くので除外する。
            head: runMysql(
              mysqlPort,
              `SELECT state, has_activity_diagnostics, writer_generation, HEX(writer_id), HEX(latest_checkpoint_resource_id), compacted_through_revision, recovery_status, recovery_detail_code FROM qwen_managed_agent.ma_session_head WHERE ${sessionFilter}`,
              probeMs,
            ),
            // Every journal transaction except those renewals, by writer
            // generation and operation; an older generation's renewals stay
            // counted in staleWriterTx below.
            // それらの更新（renewActivation）を除くすべてのジャーナルトランザクションを、書き込み世代と
            // 操作ごとに集計する。古い世代の更新は下の staleWriterTx で引き続き数える。
            journal: runMysql(
              mysqlPort,
              `SELECT writer_generation, operation, COUNT(*), MAX(journal_revision) FROM qwen_managed_agent.ma_session_journal_tx WHERE ${sessionFilter} AND operation <> 'renewActivation' GROUP BY writer_generation, operation ORDER BY writer_generation, operation`,
              probeMs,
            ),
            staleWriterTx: runMysql(
              mysqlPort,
              `SELECT COUNT(*) FROM qwen_managed_agent.ma_session_journal_tx WHERE ${sessionFilter} AND writer_generation < (SELECT writer_generation FROM qwen_managed_agent.ma_session_head WHERE ${sessionFilter})`,
              probeMs,
            ),
          };
        };
        // The replacement must go quiet first: a late write of its own inside
        // the wake window would otherwise read as a stale mutation.
        // The window matches the wait after the wake, so a replacement-side
        // writer slower than the window cannot pass here and fail there.
        // A dead owner would hold every snapshot still as well, so each wait
        // from here on watches the replacement pair, and so does the verdict.
        // まず交代先が静かになる必要がある: そうでないと、起床時間窓の中での交代先自身の遅い書き込みが、
        // 古い側による変更に見えてしまう。この時間窓は起床後の待ち時間と一致させてあるので、時間窓より
        // 遅い交代先側の書き込みがここを通過して後で失敗する、ということは起こらない。死んだ所有者でも
        // スナップショットは静止して見えるので、ここから先の待機と最終判定は交代先のペアを監視する。
        const owners = [replacementSpring, finishingHarness];
        let beforeWake = fencedState();
        await waitUntil(
          'Replacement quiet before the wake',
          async (remainingMs) => {
            await new Promise((resolve) => setTimeout(resolve, 6_000));
            const settled = fencedState(Math.max(1, remainingMs - 6_000));
            const moved = (
              Object.keys(settled) as Array<keyof typeof settled>
            ).filter(
              (key) => !isDeepStrictEqual(beforeWake[key], settled[key]),
            );
            const previous = beforeWake;
            beforeWake = settled;
            if (moved.length > 0) {
              throw new Error(
                `still moving: ${moved.map((key) => `${key}: ${JSON.stringify(previous[key]).slice(0, 1_000)} -> ${JSON.stringify(settled[key]).slice(0, 1_000)}`).join(' | ')}`,
              );
            }
            return true;
          },
          90_000,
          owners,
        );
        if (beforeWake.session.split('\t')[0] !== boots[boots.length - 1]) {
          throw new Error(
            `The replacement did not move the Session binding: ${beforeWake.session}`,
          );
        }
        const formerProbes = [
          [`${springUrl}/actuator/health`, 'former Spring'],
          [`http://127.0.0.1:${harnessPort}/health`, 'former Harness'],
        ] as const;
        const answers = (url: string) =>
          fetch(url, {
            headers: { authorization: `Bearer ${harnessToken}` },
            signal: AbortSignal.timeout(1_000),
          }).then(
            () => true,
            () => false,
          );
        // Non-vacuity: alive but silent before SIGCONT, answering after.
        // 非空虚性: SIGCONT 前は生きているが応答せず、SIGCONT 後は応答すること。
        for (const [url, name] of formerProbes) {
          if (await answers(url)) {
            throw new Error(
              `The ${name} answered before SIGCONT; the freeze did not take effect`,
            );
          }
        }
        for (const child of frozenChildren) {
          if (!processTreeExists(child.child)) {
            throw new Error(`${child.name} did not survive the freeze`);
          }
        }
        // A woken Harness with no home would leave every check below
        // holding by absence instead of by fencing.
        // HOME の無い Harness を起こすと、以下のチェックはすべて締め出しではなく「不在」によって成立してしまう。
        if (!existsSync(harnessHome)) {
          throw new Error(
            'Frozen control-plane arm lost the Harness home the wake depends on',
          );
        }
        // The writer axis has its own witness: the woken Harness still holds
        // its stale writer grant, and only the store's writer-grant check
        // answers with this refusal. It must not appear before the wake.
        // After the wake the Harness's whole output is kept, not the log's
        // rolling tail, so a busy Harness cannot push the refusal out.
        // 書き込み側の軸には専用の証拠がある: 起こされた Harness は古い書き込み許可（writer grant）を保持した
        // ままで、この拒否メッセージを返すのは Store の writer-grant チェックだけ。起床前に現れてはならない。
        // 起床後は Harness の出力全体を保持する（ログの末尾 32KB だけではない）ので、忙しい Harness が
        // 拒否メッセージを押し出してしまうことはない。
        const staleWriterRefusal =
          'The Managed Session writer grant is stale or unavailable';
        if (harness.log().includes(staleWriterRefusal)) {
          throw new Error(
            `The former Harness met the writer fence before the wake:\n${harness.log()}`,
          );
        }
        let harnessOutputSinceWake = '';
        const recordSinceWake = (chunk: Buffer) => {
          harnessOutputSinceWake += chunk.toString();
        };
        harness.child.stdout?.on('data', recordSinceWake);
        harness.child.stderr?.on('data', recordSinceWake);
        const staleWriterRefusals = () =>
          harnessOutputSinceWake.split(staleWriterRefusal).length - 1;
        // The general log names every statement the woken Spring sends, so
        // a claim UPDATE carrying the former owner id proves the wake really
        // exercised the stale authority instead of idling past the check.
        // general log（一般クエリログ）は起こされた Spring が送るすべての文を記録するので、旧所有者 id を含む
        // claim の UPDATE があれば、起床が検査をやり過ごしたのではなく古い権限を実際に行使したことの証明になる。
        runMysql(mysqlPort, "SET GLOBAL log_output = 'TABLE'");
        runMysql(mysqlPort, "SET GLOBAL general_log = 'ON'");
        const wokeAt = runMysql(mysqlPort, 'SELECT NOW(6)');
        const modelRequestsBeforeWake = fake?.requests.length ?? 0;
        for (const child of frozenChildren.splice(0)) {
          signalProcessTree(child.child, 'SIGCONT');
        }
        await waitUntil(
          'Former control plane wake',
          async () =>
            (
              await Promise.all(formerProbes.map(([url]) => answers(url)))
            ).every(Boolean),
          30_000,
          owners,
        );
        // The witness is a renewal or retry the woken coordinator still sends
        // on its stale claim; a coordinator that stopped sending a write it
        // knows is stale would need another witness, not a skipped one.
        // 証拠は、起こされたコーディネーターが古い claim のまま送り続ける更新または再試行。古いと分かっている
        // 書き込みを送らなくなったコーディネーターには別の証拠が必要であり、検証を省略してよいわけではない。
        const staleClaimUpdates = (timeoutMs = 10_000) =>
          Number(
            runMysql(
              mysqlPort,
              `SELECT COUNT(*) FROM mysql.general_log WHERE event_time >= ${sqlString(wokeAt)} AND command_type = 'Query' AND CONVERT(argument USING utf8mb4) REGEXP 'UPDATE[[:space:]]+ma_turn[[:space:]]' AND CONVERT(argument USING utf8mb4) NOT LIKE '%general_log%' AND LOCATE(${sqlString(formerDispatchOwner)}, CONVERT(argument USING utf8mb4)) > 0`,
              timeoutMs,
            ),
          );
        await waitUntil(
          'Woken control plane exercises its stale claim',
          (remainingMs) => staleClaimUpdates(remainingMs) > 0,
          30_000,
          owners,
        );
        await waitUntil(
          'Woken Harness meets the writer fence',
          () => staleWriterRefusals() > 0,
          30_000,
          owners,
        );
        // Several dispatch lease periods for anything the wake set in motion.
        // 起床が動かし始めたものがあれば表に出るよう、ディスパッチのリース期間数回分待つ。
        await new Promise((resolve) => setTimeout(resolve, 6_000));
        const afterWake = fencedState();
        // The probes are synchronous: let the loop record an exit during
        // them before the owners are checked.
        // 確認クエリは同期実行なので、その間に起きた子プロセスの終了をイベントループに記録させてから
        // （setImmediate で 1 周回してから）所有者の生存を確認する。
        await new Promise((resolve) => setImmediate(resolve));
        for (const owner of owners) {
          if (childExited(owner.child)) {
            throw new Error(
              `${owner.name} exited inside the wake window\n${owner.log()}`,
            );
          }
        }
        const moved = (
          Object.keys(afterWake) as Array<keyof typeof afterWake>
        ).filter((key) => !isDeepStrictEqual(beforeWake[key], afterWake[key]));
        const staleAttempts = staleClaimUpdates();
        // Evidence, not a gate: every write the woken Spring sent on the
        // connections that carried its stale owner id, by statement head.
        // 合否判定ではなく証拠: 起こされた Spring が、古い所有者 id を運んだ接続上で送ったすべての書き込みを、
        // 文の先頭部分ごとに集計する。
        const staleConnectionWrites = runMysql(
          mysqlPort,
          `SELECT LEFT(CONVERT(argument USING utf8mb4), 48), COUNT(*) FROM mysql.general_log WHERE event_time >= ${sqlString(wokeAt)} AND command_type = 'Query' AND CONVERT(argument USING utf8mb4) REGEXP '^[[:space:]]*(UPDATE|INSERT|DELETE|REPLACE)' AND thread_id IN (SELECT thread_id FROM (SELECT DISTINCT thread_id FROM mysql.general_log WHERE event_time >= ${sqlString(wokeAt)} AND CONVERT(argument USING utf8mb4) NOT LIKE '%general_log%' AND LOCATE(${sqlString(formerDispatchOwner)}, CONVERT(argument USING utf8mb4)) > 0) AS stale) GROUP BY 1 ORDER BY 1`,
        )
          .split('\n')
          .filter(Boolean);
        runMysql(mysqlPort, "SET GLOBAL general_log = 'OFF'");
        const awake = await publicTranscript(
          replacementSpringUrl,
          tenant,
          session.id,
        );
        // staleWriterTx counts the former writer's commits from before the
        // freeze too, so it is compared across the wake, never against zero.
        // staleWriterTx は凍結前の旧書き込み側のコミットも数えるので、0 と比べるのではなく、
        // 起床の前後で比較する。
        if (
          !isDeepStrictEqual(beforeWake, afterWake) ||
          awake.text !== modelRoundResponse ||
          awake.terminals.length !== 1
        ) {
          throw new Error(
            `Woken former control plane mutated the takeover: moved=${moved.join(',') || 'none'} before=${JSON.stringify(beforeWake)} after=${JSON.stringify(afterWake)} text=${JSON.stringify(awake.text)} terminals=${awake.terminals.length}`,
          );
        }
        fencedWriterJson = JSON.stringify(
          {
            fencedFormerControlPlane: true,
            formerDispatchOwner,
            staleClaimUpdates: staleAttempts,
            staleWriterRefusals: staleWriterRefusals(),
            staleConnectionWrites,
            harnessBootId: afterWake.session.split('\t')[0],
            journalHead: afterWake.head,
            staleWriterTx: afterWake.staleWriterTx,
            turn: afterWake.turns,
            modelRequestsAfterWake:
              (fake?.requests.length ?? 0) - modelRequestsBeforeWake,
            visibleText: awake.text,
          },
          null,
          2,
        );
        // Two live control planes over one Session would race for the next
        // Turn's claim — routing that is out of scope — so the former pair
        // leaves before the Session is used again.
        // 1 つのセッションに 2 つの生きたコントロールプレーンがあると、次のターンの claim を奪い合う
        // （その振り分けはこのテストの対象外）。そこでセッションを再び使う前に旧ペアを退場させる。
        await crashChild(harness.child, `${hostedHarnessLabel} (original)`);
        await crashChild(
          spring.child,
          'Spring Managed Agent Server (original)',
        );
      }

      // The Session keeps working, and what the next Turn's model sees is
      // the recovered history: one copy of the original prompt and answer,
      // none of the retracted prefixes.
      // セッションは引き続き使え、次のターンでモデルが見るのは回復後の履歴: 元のプロンプトと回答が
      // 1 つずつで、撤回された接頭辞は含まれない。
      const cursor = Math.max(
        0,
        ...recovered.events.map((event) => event.sequence),
      );
      const nextResponse = await fetch(
        `${replacementSpringUrl}/v1/agents/sessions/${session.id}/events`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'idempotency-key': `model-round-next-${session.id}`,
            ...tenantHeaders(tenant),
          },
          body: JSON.stringify({
            type: 'agent.session.input.message',
            input: [
              {
                type: 'text',
                text: `${modelRoundNextMarker}. Reply exactly ${modelRoundNextResponse}.`,
              },
            ],
          }),
        },
      );
      if (nextResponse.status !== 202) {
        throw new Error(
          `Next model-round Turn returned ${nextResponse.status}: ${await nextResponse.text()}`,
        );
      }
      const nextTurn = await waitForTerminal(
        replacementSpringUrl,
        tenant,
        session.id,
        cursor,
        replacementSpring,
        60_000,
      );
      const nextTerminals = nextTurn.events.filter((event) => event.terminal);
      const nextText = nextTurn.events
        .filter((event) => event.type === 'item.output_text.delta')
        .map(eventText)
        .join('');
      const nextRequest = [...(fake?.requests ?? [])]
        .reverse()
        .find(({ body }) =>
          JSON.stringify(body['messages']).includes(modelRoundNextMarker),
        );
      const history = JSON.stringify(nextRequest?.body['messages'] ?? []);
      const occurrences = (needle: string) => history.split(needle).length - 1;
      // The answer string also sits inside the original prompt, so one
      // prompt plus one answer is exactly two.
      // 回答文字列は元のプロンプトの中にも含まれているので、プロンプト 1 つ + 回答 1 つでちょうど 2 回出現する。
      if (
        nextTerminals.length !== 1 ||
        nextTerminals[0].type !== 'turn.completed' ||
        nextText !== modelRoundNextResponse ||
        terminalRows() !== 2 ||
        occurrences(modelRoundMarker) !== 1 ||
        occurrences(modelRoundResponse) !== 2 ||
        modelRoundPartials.some((partial) => history.includes(partial))
      ) {
        throw new Error(
          `Next Turn after the model-round takeover failed: terminals=${JSON.stringify(nextTerminals)} text=${JSON.stringify(nextText)} terminalRows=${terminalRows()} history=${history}`,
        );
      }

      resultJson = JSON.stringify(
        {
          sessionId: session.id,
          harnessBootIds: boots,
          writerGenerations: heads.map((head) => head[0]),
          journalRevisions: heads.map((head) => head[1]),
          committedSequences: heads.map((head) => head[2]),
          replacedGenerations: modelRoundPartials.length,
          modelRoundRequests: roundRequests.length,
          equalSavedRequests: true,
          retractedPrefixes: modelRoundPartials,
          visibleText: recovered.text,
          physicalToolExecutions: executionCount,
          terminalTurns: terminalRows(),
          journalAdmissions: admissionCount,
          admissionResources,
          nextTurnHistoryClean: true,
          // As in the frozen-owner arm, one key cannot mean both intents.
          // 凍結所有者シナリオと同様、1 つのキーで両方の意図を表すことはできない。
          oldHarnessDiskDeleted:
            !frozenControlPlane && !existsSync(harnessHome),
          harnessHomeRetainedForWake:
            frozenControlPlane && existsSync(harnessHome),
        },
        null,
        2,
      );
    } else {
      const secondResponse = await fetch(
        `${replacementSpringUrl}/v1/agents/sessions/${session.id}/events`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'idempotency-key': `failover-second-${Date.now()}`,
            ...tenantHeaders(tenant),
          },
          body: JSON.stringify({
            type: 'agent.session.input.message',
            input: [
              {
                type: 'text',
                text: `${failoverSecondMarker}. Use the prior conversation and reply exactly ${failoverSecondResponse}.`,
              },
            ],
          }),
        },
      );
      if (secondResponse.status !== 202) {
        throw new Error(
          `Second failover Turn returned ${secondResponse.status}: ${await secondResponse.text()}`,
        );
      }
      const secondTurn = await waitForTerminal(
        replacementSpringUrl,
        tenant,
        session.id,
        firstTurnLastSequence,
        replacementSpring,
      );
      const secondTerminal = secondTurn.events.find((event) => event.terminal);
      if (secondTerminal?.type !== 'turn.completed') {
        throw new Error(
          `Second failover Turn ended with ${secondTerminal?.type ?? 'no terminal event'}`,
        );
      }

      if (bigOutput) {
        assertPublicAnswer(secondTurn.events, failoverSecondResponse);
        assertStoredAnswer(
          mysqlPort,
          tenant,
          session.id,
          failoverFirstResponse,
        );
        assertStoredAnswer(
          mysqlPort,
          tenant,
          session.id,
          failoverSecondResponse,
        );
      }

      const secondRequest = [...(fake?.requests ?? [])]
        .reverse()
        .find(({ body }) =>
          JSON.stringify(body['messages']).includes(failoverSecondMarker),
        );
      const restoredMessages = JSON.stringify(
        secondRequest?.body['messages'] ?? [],
      );
      if (
        !restoredMessages.includes(failoverFirstMarker) ||
        !restoredMessages.includes(failoverFirstResponse) ||
        restoredMessages.includes(failoverMissingResponse)
      ) {
        throw new Error(
          'Replacement Harness did not restore first-Turn context',
        );
      }

      const secondBootId = runMysql(
        mysqlPort,
        `SELECT harness_boot_id FROM qwen_managed_agent.ma_session WHERE ${sessionFilter}`,
      );
      const secondHead = runMysql(
        mysqlPort,
        `SELECT writer_generation, journal_revision, committed_sequence FROM qwen_managed_agent.ma_session_head WHERE ${sessionFilter}`,
      )
        .split('\t')
        .map(Number);
      const terminalCount = Number(
        runMysql(
          mysqlPort,
          `SELECT COUNT(*) FROM qwen_managed_agent.ma_public_event WHERE ${sessionFilter} AND stream_kind='SESSION' AND stream_id=X'' AND is_terminal=TRUE`,
        ),
      );
      if (
        secondBootId.length === 0 ||
        secondBootId === firstBootId ||
        secondHead.length !== 3 ||
        secondHead[0] <= firstHead[0] ||
        secondHead[1] <= firstHead[1] ||
        secondHead[2] <= firstHead[2] ||
        terminalCount !== 2
      ) {
        throw new Error(
          `Failover audit failed: boot=${firstBootId}->${secondBootId} head=${firstHead.join(',')}->${secondHead.join(',')} terminals=${terminalCount}`,
        );
      }

      resultJson = JSON.stringify(
        {
          sessionId: session.id,
          firstHarnessBootId: firstBootId,
          replacementHarnessBootId: secondBootId,
          writerGeneration: `${firstHead[0]} -> ${secondHead[0]}`,
          journalRevision: `${firstHead[1]} -> ${secondHead[1]}`,
          committedSequence: `${firstHead[2]} -> ${secondHead[2]}`,
          terminalTurns: terminalCount,
          ...(bigOutput
            ? {
                expectedCharacters: failoverFirstResponse.length,
                expectedUtf8Bytes: Buffer.byteLength(failoverFirstResponse),
                shortControlCharacters: failoverSecondResponse.length,
                fullTextPreserved: true,
              }
            : {}),
          restoredFirstTurnContext: true,
          oldHarnessDiskDeleted: !existsSync(harnessHome),
        },
        null,
        2,
      );
    }
    if (verificationMode) {
      // These assertions run after every A/B primary gate, never in place of it.
      // Hook Sessions keep their component Runtime mounted between Turns; the
      // native hosted-cleanup receipt is not their release contract. The relief
      // Turn below still proves that the Session accepts more work.
      // これらの検証は A/B の主要ゲートの後に必ず実行され、その代わりになることはない。
      // フック付きセッションはターン間でコンポーネントの Runtime をマウントしたままにするので、ネイティブの
      // hosted-cleanup 受領証はそれらの解放契約ではない（だから command-rewrite では待たない）。
      // 下の救済（relief）ターンは、セッションがさらに仕事を受け付けることを引き続き証明する。
      if (!commandRewriteRecovery)
        await waitUntil(
          'Runtime cleanup before next Turn',
          () => {
            const state = runMysql(
              mysqlPort,
              `SELECT session_state FROM qwen_managed_agent.ma_runtime_session WHERE runtime_session_id=${sqlString(originalRuntimeSessionId!)}`,
            );
            const confirmed = runMysql(
              mysqlPort,
              `SELECT COUNT(*) FROM qwen_managed_agent.ma_session_journal_tx WHERE ${sessionFilter} AND command_id=${sqlString(`hosted-cleanup:${originalRuntimeSessionId}:${originalRuntimeSessionId}:confirmed`)}`,
            );
            return state === 'RELEASED' && confirmed === '1';
          },
          30_000,
          replacementHarness,
        );
      const originalPage = await fetchJson<PublicList<PublicEvent>>(
        `${replacementSpringUrl}/v1/agents/sessions/${session.id}/events?after=0&limit=100`,
        { headers: tenantHeaders(tenant) },
      );
      if (originalPage.data.filter((event) => event.terminal).length !== 1)
        throw new Error(
          'Original Turn must have exactly one public terminal before relief',
        );
      const originalCursor = Math.max(
        0,
        ...originalPage.data.map((event) => event.sequence),
      );
      const reliefUrl = `${replacementSpringUrl}/v1/agents/sessions/${session.id}/events`;
      const reliefHeaders = {
        'content-type': 'application/json',
        'idempotency-key': `g3-relief-${session.id}`,
        ...tenantHeaders(tenant),
      };
      const reliefBody = JSON.stringify({
        type: 'agent.session.input.message',
        input: [
          {
            type: 'text',
            text: `${reliefMarker}. Reply exactly ${reliefResponse}. Use no tools.`,
          },
        ],
      });
      if (approvalFault === 'admission-reply-lost') {
        await postAndDropReply(reliefUrl, reliefBody, reliefHeaders);
      }
      const relief = await fetch(reliefUrl, {
        method: 'POST',
        headers: reliefHeaders,
        body: reliefBody,
      });
      if (relief.status !== 202)
        throw new Error(
          `Relief Turn admission returned ${relief.status}: ${await relief.text()}`,
        );
      const reliefTurn = await waitForTerminal(
        replacementSpringUrl,
        tenant,
        session.id,
        originalCursor,
        replacementSpring,
        60_000,
      );
      const reliefTerminals = reliefTurn.events.filter(
        (event) => event.terminal,
      );
      const reliefText = reliefTurn.events
        .filter((event) => event.type === 'item.output_text.delta')
        .map(eventText)
        .join('');
      if (
        reliefTerminals.length !== 1 ||
        reliefTerminals[0].type !== 'turn.completed' ||
        reliefText !== reliefResponse
      )
        throw new Error(
          `Relief Turn did not finish: terminals=${JSON.stringify(reliefTerminals)} text=${JSON.stringify(reliefText)}`,
        );
      const reliefRequests = (fake?.requests ?? []).filter((request) =>
        JSON.stringify(request.body.messages).includes(reliefMarker),
      );
      if (reliefRequests.length !== 1)
        throw new Error(
          `Relief Turn inference count differs: ${reliefRequests.length}`,
        );
      if (approvalFault === 'admission-reply-lost') {
        // C4: the retried Idempotency-Key must land on the original
        // admission. A second Turn row would mean the lost reply was
        // re-admitted instead of reconciled.
        // C4: 再試行した Idempotency-Key は元の受付に着地しなければならない。ターン行が 2 つあれば、
        // 失われた応答が整合（reconcile）されずに再受付されたことになる。
        const turnRows = Number(
          runMysql(
            mysqlPort,
            `SELECT COUNT(*) FROM qwen_managed_agent.ma_turn WHERE ${sessionFilter}`,
          ),
        );
        if (turnRows !== 2)
          throw new Error(
            `Lost admission reply produced ${turnRows} Turn rows, not two`,
          );
      }
      const finalTerminalCount = Number(
        runMysql(
          mysqlPort,
          `SELECT COUNT(*) FROM qwen_managed_agent.ma_public_event WHERE ${sessionFilter} AND stream_kind='SESSION' AND stream_id=X'' AND is_terminal=TRUE`,
        ),
      );
      if (finalTerminalCount !== 2)
        throw new Error(
          `Expected one terminal per original/relief Turn, observed ${finalTerminalCount}`,
        );
      saveEvidence('post-turn-events.json', {
        cursorBeforeRelief: originalCursor,
        original: originalPage.data,
        relief: reliefTurn.events,
        sqlTerminalCount: finalTerminalCount,
      });
      const close = await fetch(
        `${replacementSpringUrl}/v1/agents/sessions/${session.id}/close`,
        {
          method: 'POST',
          headers: {
            'idempotency-key': `g3-close-${session.id}`,
            ...tenantHeaders(tenant),
          },
        },
      );
      if (close.status !== 202)
        throw new Error(
          `Close admission returned ${close.status}: ${await close.text()}`,
        );
      const closeOperation = (await close.json()) as Record<string, unknown>;
      await waitUntil(
        'Reliable close operation completion',
        async () => {
          const operation = await fetchJson<Record<string, unknown>>(
            `${replacementSpringUrl}/v1/agents/sessions/${session.id}/operations/${closeOperation.id}`,
            { headers: tenantHeaders(tenant) },
          );
          if (operation.status === 'failed')
            throw new Error(
              `Close operation failed: ${JSON.stringify(operation)}`,
            );
          return operation.status === 'completed';
        },
        60_000,
        replacementSpring,
      ).catch((cause: unknown) => {
        const runtime = runMysql(
          mysqlPort,
          `SELECT runtime_session_id, session_state, binding_id, runtime_generation FROM qwen_managed_agent.ma_runtime_session WHERE runtime_session_id=${sqlString(originalRuntimeSessionId!)}`,
        );
        throw new Error(
          `Reliable close operation completion failed; runtime sessions: ${runtime}`,
          { cause },
        );
      });
      const closedSession = await fetchJson<Record<string, unknown>>(
        `${replacementSpringUrl}/v1/agents/sessions/${session.id}`,
        { headers: tenantHeaders(tenant) },
      );
      if (closedSession.status !== 'closed')
        throw new Error(
          `Reliable close completed with Session status ${closedSession.status}`,
        );
      const summary = {
        mode: verificationMode,
        fault: approvalFault ?? null,
        // C1/C2 must not report the later relief Turn's terminal commit as
        // part of the original fault window.
        // C1/C2 は、後の救済ターンの終端コミットを元の障害時間窓の一部として報告してはならない。
        faultObservations: originalFaultObservations ?? {
          terminalRejects: 0,
          terminalAccepts: 0,
          terminalAcceptsAtBarrier: 0,
          postCrashTerminalAccepts: 0,
        },
        sessionId: session.id,
        originalRuntimeSessionId,
        originalActionId: originalApprovalId,
        originalTerminal: verifiedOriginalTerminal ?? 'turn.completed',
        nextTurnCompleted: true,
        nextTurnRequests: reliefRequests.length,
        terminalCount: finalTerminalCount,
        closeAdmission: close.status,
        closeCompleted: true,
        oldHarnessHomeDeleted: !existsSync(harnessHome),
      };
      saveEvidence('summary.json', summary);
      g3SummaryJson = JSON.stringify(summary, null, 2);
    }
  } else if (!loopSkill && !loopFire) {
    // 【補足】既定モード（フラグなし）: 本物の LLM（--model と settings.json のプロバイダー）を使い、
    // モデルに実際のツール（ファイル書き込み）を呼ばせて、ワークスペースに副作用ファイルができること、
    // 回答とイベントが DB と公開 API に正しく記録されることを確認する「実モデル E2E」。
    const idempotencyKey = `create-${Date.now()}`;
    const prompt = [
      'Before using any tool, emit the visible text MODEL_READY.',
      'Then call write_file exactly once to write the exact text',
      JSON.stringify(sideEffectContent),
      'to the relative path',
      JSON.stringify(sideEffectName),
      'under the session working directory.',
      'Call no other tool before or after it.',
      'After the tool succeeds, reply TOOL_DONE. Do not ask a question.',
    ].join(' ');
    const body = JSON.stringify({
      agent_id: 'qwen-code',
      input: [{ type: 'text', text: prompt }],
      workspace: { workspace_id: boundWorkspaceId },
      metadata: { title: 'Real model cold Runtime E2E' },
    });
    const requestStartedAt = Date.now();
    const createResponse = await fetch(`${springUrl}/v1/agents/sessions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'idempotency-key': idempotencyKey,
        ...tenantHeaders(tenant),
      },
      body,
    });
    if (createResponse.status !== 202) {
      throw new Error(
        `Session create returned ${createResponse.status}: ${await createResponse.text()}`,
      );
    }
    const createdAt = Date.now();
    const session = (await createResponse.json()) as PublicSession;
    const observed = new Map<
      number,
      { event: PublicEvent; observedAt: number }
    >();
    let after = 0;
    await waitUntil(
      'Managed Turn terminal event',
      async () => {
        const page = await fetchJson<PublicList<PublicEvent>>(
          `${springUrl}/v1/agents/sessions/${session.id}/events?after=${after}&limit=100`,
          { headers: tenantHeaders(tenant) },
        );
        const now = Date.now();
        for (const event of page.data) {
          observed.set(event.sequence, { event, observedAt: now });
          after = Math.max(after, event.sequence);
        }
        return page.data.some((event) => event.terminal);
      },
      180_000,
      spring,
    );

    const ordered = [...observed.values()].sort(
      (left, right) => left.event.sequence - right.event.sequence,
    );
    const firstModel = ordered.find(({ event }) =>
      ['item.output_text.delta', 'item.reasoning.delta'].includes(event.type),
    );
    const runtimeReady = ordered.find(
      ({ event }) => event.type === 'environment.ready',
    );
    const terminal = ordered.find(({ event }) => event.terminal);
    if (!firstModel || !runtimeReady || !terminal) {
      throw new Error(
        `Expected model, Runtime, and terminal events; got ${ordered.map(({ event }) => event.type).join(', ')}`,
      );
    }
    if (terminal.event.type !== 'turn.completed') {
      throw new Error(`Managed Turn ended with ${terminal.event.type}`);
    }
    if (runtimeReady.event.sequence >= firstModel.event.sequence) {
      throw new Error(
        'Runtime readiness did not precede the first model event ' +
          `(firstModelSequence=${firstModel.event.sequence}, ` +
          `runtimeReadySequence=${runtimeReady.event.sequence}, ` +
          `firstModelEventMs=${firstModel.observedAt - requestStartedAt}, ` +
          `runtimeReadyMs=${runtimeReady.observedAt - requestStartedAt}, ` +
          `runtimeDelayMs=${runtimeDelayMs})`,
      );
    }
    if (!existsSync(sideEffect)) {
      throw new Error('Tool side effect file was not created');
    }
    if (readFileSync(sideEffect, 'utf8') !== sideEffectContent) {
      throw new Error('Tool side effect content did not match');
    }
    // Tool calls execute through the Broker worker, which does not publish
    // item.tool_call.* public events without O2 publication; the durable
    // execution record is the public-feed-independent proof.
    // ツール呼び出しは Broker の Worker 経由で実行され、O2 の公開機能なしでは item.tool_call.* の公開
    // イベントを出さない。永続的な実行レコード（ma_tool_execution）が、公開フィードに依存しない証拠になる。
    const executions = runMysql(
      mysqlPort,
      `SELECT COUNT(*), GROUP_CONCAT(DISTINCT execution_state) FROM qwen_managed_agent.ma_tool_execution`,
    ).split('\t');
    if (executions[0] !== '1' || executions[1] !== 'SETTLED') {
      // The temporary MySQL data dir is deleted on exit, so the failure
      // message is the only place the offending executions can still be
      // identified: two tool_call_ids mean the model called another tool,
      // one tool_call_id across two rows means a duplicate dispatch.
      // 一時的な MySQL のデータディレクトリは終了時に削除されるので、問題の実行を特定できるのは失敗メッセージ
      // だけ: tool_call_id が 2 種類ならモデルが別のツールを呼んだ、1 つの tool_call_id が 2 行にまたがるなら
      // 二重ディスパッチ。
      const rows = runMysql(
        mysqlPort,
        'SELECT execution_call_id, tool_call_id, execution_state FROM qwen_managed_agent.ma_tool_execution',
      );
      throw new Error(
        `Tool execution audit failed: ${executions.join(',')}\n${rows}`,
      );
    }

    const replay = await fetch(`${springUrl}/v1/agents/sessions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'idempotency-key': idempotencyKey,
        ...tenantHeaders(tenant),
      },
      body,
    });
    const replaySession = (await replay.json()) as PublicSession;
    if (
      replay.status !== 202 ||
      replaySession.id !== session.id ||
      replay.headers.get('x-qwen-idempotent-replay') !== 'true'
    ) {
      throw new Error('Idempotent create replay did not return the Session');
    }
    // The probe carries an actor holding a read grant on the Session's
    // Workspace, so its 404 can only come from the tenant scope: without the
    // actor, a bound Session 404s through the grant check and would mask a
    // tenant-scoping leak.
    // この確認リクエストは、セッションのワークスペースに読み取り権限を持つアクターを伴うので、その 404 は
    // テナントのスコープからしか来ない: アクターが無いと、バインド済みセッションは権限チェックで 404 になり、
    // テナント分離の漏れを覆い隠してしまう。
    // 【補足】別テナント（other-tenant）からは自テナントのセッションが見えないこと（マルチテナント分離）の検証。
    const crossTenant = await fetch(
      `${springUrl}/v1/agents/sessions/${session.id}`,
      { headers: tenantHeaders('other-tenant') },
    );
    if (crossTenant.status !== 404) {
      throw new Error(`Cross-tenant lookup returned ${crossTenant.status}`);
    }
    const durable = runMysql(
      mysqlPort,
      `SELECT COUNT(*), COUNT(DISTINCT sequence_id), SUM(is_terminal) FROM qwen_managed_agent.ma_public_event WHERE tenant_id='${tenant}' AND session_id='${session.id}' AND stream_kind='SESSION' AND stream_id=X''`,
    ).split('\t');
    if (
      durable.length !== 3 ||
      durable[0] !== durable[1] ||
      durable[2] !== '1'
    ) {
      throw new Error(`Durable event audit failed: ${durable.join(',')}`);
    }

    resultJson = JSON.stringify(
      {
        model,
        sessionId: session.id,
        createAdmissionMs: createdAt - requestStartedAt,
        firstModelEventMs: firstModel.observedAt - requestStartedAt,
        runtimeReadyMs: runtimeReady.observedAt - requestStartedAt,
        terminalMs: terminal.observedAt - requestStartedAt,
        modelBeforeRuntimeReady:
          firstModel.event.sequence < runtimeReady.event.sequence,
        toolSideEffect: true,
        idempotentReplay: true,
        crossTenantStatus: crossTenant.status,
        durableEventCount: Number(durable[0]),
      },
      null,
      2,
    );
  }
} catch (error) {
  // 【補足】シナリオのどこかで失敗した場合: エラーを記録し、DB がまだ生きていれば主要テーブル
  // （ターン・公開イベント・セッション・ツール実行・ジャーナルヘッド）の中身をダンプして原因調査に備える。
  // 一時ディレクトリは後で消えるので、ここで出力しておかないと証拠が残らない。
  failure = error;
  console.error(error);
  if (dumpPort !== undefined) {
    try {
      console.error(
        `\n--- Durable state ---\nturns:\n${runMysql(dumpPort, 'SELECT turn_id, status, error_code, is_submission_attempted, harness_event_epoch, dispatch_owner, dispatch_lease_until FROM qwen_managed_agent.ma_turn')}\nevents:\n${runMysql(dumpPort, 'SELECT stream_kind, HEX(stream_id), sequence_id, turn_id, event_type, is_terminal, source_key FROM qwen_managed_agent.ma_public_event ORDER BY stream_kind, stream_id, sequence_id')}\nsessions:\n${runMysql(dumpPort, 'SELECT session_id, harness_boot_id, harness_event_epoch, harness_last_event_id FROM qwen_managed_agent.ma_session')}\nexecutions:\n${runMysql(dumpPort, 'SELECT execution_call_id, execution_state, dispatch_generation FROM qwen_managed_agent.ma_tool_execution')}\njournal:\n${runMysql(dumpPort, 'SELECT session_id, state, writer_generation, journal_revision, committed_sequence FROM qwen_managed_agent.ma_session_head')}`,
      );
    } catch (dumpError) {
      console.error(`Durable state dump failed: ${String(dumpError)}`);
    }
  }
  if (replacementBrokerProxy !== undefined) {
    console.error(
      `\n--- Replacement Runtime Broker requests ---\n${replacementBrokerProxy.observations().join('\n')}`,
    );
  }
  for (const child of children) {
    console.error(`\n--- ${child.name} tail ---\n${child.log()}`);
  }
  if (existsSync(mysqlError)) {
    console.error(
      `\n--- MySQL error tail ---\n${readFileSync(mysqlError, 'utf8').slice(-16_384)}`,
    );
  }
} finally {
  // 【補足】成功・失敗にかかわらず必ず実行される後片付け: SSE 監視の中断、凍結プロセスの起床、
  // 子プロセスを起動の逆順で停止、各プロキシと偽 LLM サーバーのクローズ、一時ディレクトリの削除
  // （失敗時に QWEN_MANAGED_E2E_KEEP_TMP=1 なら調査用に残す）。
  // Abort any pending B2 SSE capture so an early arm failure exits promptly
  // instead of waiting out the capture's budget on an open socket.
  // 保留中の B2 SSE 記録を中断し、シナリオが早期に失敗した場合でも、開いたソケット上で記録の予算
  // いっぱい待たずに素早く終了できるようにする。
  for (const observer of b2SseObservers) observer.controller.abort();
  // A frozen Harness holds SIGTERM pending from stopChild; wake it before
  // teardown so teardown does not burn the 10-second stall on every path,
  // failure or success. `harness` is try-block scoped, so reach it through
  // the children registry by its start() name — and fail loudly rather
  // than leaving a wedged writer behind when the name drifts.
  // 凍結された Harness では stopChild の SIGTERM が保留されたままになる。後片付けの前に起こしておき、
  // 失敗・成功どちらの経路でも 10 秒の待ち時間を無駄にしないようにする。`harness` は try ブロックの
  // スコープ内の変数なので、start() で付けた名前を使って children 登録簿から探す — 名前がずれた場合は、
  // 固まった書き込み側を残すのではなく、派手に失敗させる。
  if (freeze) {
    let woke = false;
    for (const child of children) {
      if (child.name === hostedHarnessLabel) {
        signalProcessTree(child.child, 'SIGCONT');
        woke = true;
      }
    }
    if (!woke) {
      failure ??= new Error(
        'Frozen-owner arm could not find the Harness child to wake: the registry key drifted',
      );
    }
  }
  for (const child of frozenChildren.splice(0)) {
    signalProcessTree(child.child, 'SIGCONT');
  }
  for (const child of children.reverse()) {
    await stopChild(child.child);
  }
  await heldStartProxy?.close();
  await replacementBrokerProxy?.close();
  await storeFaultProxy?.close();
  // A failed G3 arm still owes the operator the model traffic that decided
  // whether the recovery resumed, replayed or never inferred at all.
  // 失敗した G3 シナリオでも、回復が「再開した / 再生した / そもそも推論しなかった」のどれかを決める
  // モデル通信の記録を、オペレーターのために残しておく必要がある。
  if (verificationMode && failure) {
    saveEvidence('model-requests.json', { requests: fake?.requests ?? [] });
  }
  releaseContinuationHold();
  for (const hold of modelRoundHolds) hold.release();
  await fake?.close();
  // An interrupt during teardown is a non-pass: the keep switch must still
  // hold, or a stopped run deletes its own evidence before the post-finally
  // throw reports it.
  // 後片付け中の割り込みも「不合格」: 保持スイッチ（QWEN_MANAGED_E2E_KEEP_TMP=1）は引き続き有効で
  // なければならない。そうでないと、止められた実行が、finally 後の throw で報告される前に自分の証拠を
  // 削除してしまう。
  if (
    (failure || receivedSignal) &&
    process.env['QWEN_MANAGED_E2E_KEEP_TMP'] === '1'
  ) {
    console.error(`Keeping temporary directory: ${temporary}`);
  } else {
    rmSync(temporary, { recursive: true, force: true });
  }
  process.removeListener('SIGINT', handleSignal);
  process.removeListener('SIGTERM', handleSignal);
}

if (failure) throw failure;
// An interrupt after the last poll — or during the finally's teardown —
// must not print the success JSON and exit 0: a supervising script would
// record a clean pass for a run the operator explicitly stopped. The
// payload stays a variable until both guards have run, so the decision
// precedes the record.
//
// 日本語
// 最後のポーリングの後 — あるいは finally の後片付け中 — に割り込みがあった場合、成功 JSON を出力して
// 終了コード 0 で終わってはならない: 監督するスクリプトが、操作者が明示的に止めた実行を「合格」と
// 記録してしまうため。出力内容は両方のガードを通過するまで変数に留めておくので、判定が記録より先に来る。
// 【補足】ESM のトップレベル await を使っているため、このファイルは main 関数なしで上から順に実行され、
// ここが実質的な終了処理になる。
if (receivedSignal) throw new Error(`Interrupted by ${receivedSignal}`);
if (approvalResultJson !== undefined) console.log(approvalResultJson);
if (g3SummaryJson !== undefined) console.log(g3SummaryJson);
if (resultJson !== undefined) {
  console.log(resultJson);
  if (fencedWriterJson !== undefined) console.log(fencedWriterJson);
}
