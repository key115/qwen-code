// 【補足】このファイルの役割: 単独モード（デーモンを使わない `qwen channel start`）のチャネル用ブリッジ。
// `qwen --acp` を子プロセスとして spawn し、標準入出力上の NDJSON で ACP（Agent Client Protocol）クライアントとして話す。
// 主な責務:
//   1. 子プロセスの起動・監視（イベントループ停止時の強制終了、終了時の状態クリア）
//   2. セッションの作成/再開、プロンプト送信と返信テキストの組み立て（prompt()）
//   3. session/update 通知をチャネル向けイベント（textChunk / toolCall / backgroundResponse 等）に変換
//   4. ツール実行の権限要求の中継とタイムアウト
//   5. ターン途中メッセージ（mid-turn message）のキュー管理と子からの drain 要求への応答
//   6. channel_loop MCP サーバー（チャネル側ツール）をセッション単位で子にバインドし、子からの MCP フレームを処理
// 生成元: packages/cli/src/commands/channel/start.ts（`new AcpBridge(bridgeOpts)`）。
// 契約（インターフェース）は ./ChannelAgentBridge.ts、デーモン版の実装は ./DaemonChannelBridge.ts。
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { Readable, Writable } from 'node:stream';
import { EventEmitter } from 'node:events';
import {
  ClientSideConnection,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
} from '@agentclientprotocol/sdk';
import type {
  Client,
  SessionNotification,
  RequestPermissionRequest,
  RequestPermissionResponse,
} from '@agentclientprotocol/sdk';
import {
  ACP_PRIVATE_PARENT_CAPABILITY_ENV,
  ACP_PRIVATE_PARENT_CAPABILITY_META_KEY,
  BACKGROUND_WORKFLOW_APPROVAL_META_KEY,
  CHANNEL_BTW_METHOD,
  CHANNEL_PROMPT_DISPLAY_TEXT_META_KEY,
  CHANNEL_PROMPT_META_KEY,
  CHANNEL_OUTPUT_MODE_META_KEY,
  CHANNEL_TASK_RESULT_META_KEY,
  CHANNEL_TASK_RESULT_PARTIAL_META_KEY,
  CHANNEL_TASK_OUTPUT_META_KEY,
  CHANNEL_TURN_NOTICE_META_KEY,
  CHANNEL_WORKFLOW_ORIGIN_META_KEY,
  ChannelPromptCancelledError,
  MID_TURN_DRAIN_BATCH,
  MID_TURN_QUEUE_MAX_CHARS,
  MID_TURN_QUEUE_MAX_MESSAGES,
  parseBackgroundResponseContext,
  resolvePromptImages,
  type AvailableCommand,
  type ChannelAgentBridge,
  type ChannelBtwResult,
  type ChannelAgentBridgePromptOptions,
  type ChannelAgentBridgeSessionOptions,
  type ChannelLoopToolHandler,
  type ChannelToolDefinition,
  type MidTurnQueueReceipt,
  type ToolCallEvent,
} from './ChannelAgentBridge.js';
import {
  CHANNEL_LOOP_MCP_SERVER_NAME,
  CHANNEL_LOOP_MCP_TOOLS,
  CLIENT_MCP_MESSAGE_METHOD,
  CLIENT_MCP_OVER_WS_CONFIG_FLAG,
  ChannelLoopMcpServer,
  SESSION_MCP_RUNTIME_ADD_METHOD,
  SESSION_MCP_RUNTIME_REMOVE_METHOD,
  selectChannelToolsForSession,
  type JsonRpcMessage,
} from './ChannelLoopTools.js';
import { sanitizeLogText } from './sanitize.js';
export type { AvailableCommand, ToolCallEvent } from './ChannelAgentBridge.js';

// 【補足】子プロセス（ACP エージェント）から親（このブリッジ）へ呼ばれる拡張メソッド名。handleExtMethod() で処理する。
// - drainMidTurnQueue: 子がツール実行バッチの合間に「ユーザーの追加メッセージはあるか」を取りに来る。
// - claimTodoStopGuardContinuation: 子の TODO 停止ガード（packages/cli/src/acp-integration/session/Session.ts の
//   #claimTodoStopGuardContinuation）が、継続処理を進めてよいかを親に確認する。【推測】このブリッジは親側に
//   「キュー済みの次プロンプト」を持たないため、既知セッションなら claimed=true、hasQueuedPrompt=false を返すだけでよい。
const MID_TURN_QUEUE_DRAIN_METHOD = 'craft/drainMidTurnQueue';
const TODO_STOP_GUARD_CONTINUATION_CLAIM_METHOD =
  'craft/claimTodoStopGuardContinuation';
/**
 * Opt-in trace of the session→owner resolution the channel tool surface
 * depends on. An unresolvable session silently narrows `tools/list` to no
 * tools, which is invisible in the model transcript, so operators need a
 * switch that costs nothing when unset.
 *
 * 日本語
 * チャネルツールの公開範囲が依存している「セッション→所有チャネル」解決を、任意で（opt-in）トレースするための環境変数。
 * 解決できないセッションでは `tools/list` が黙ってツール 0 件に絞られ、それはモデルのトランスクリプトからは見えないため、
 * 運用者には未設定時コストゼロで切り替えられるスイッチが必要になる。
 */
const CHANNEL_TOOL_DIAG_ENV = 'QWEN_CHANNEL_TOOL_DIAG';

// 【補足】コンストラクタ引数。cliEntryPath は子として起動する CLI のエントリースクリプト、
// cwd は子プロセスの作業ディレクトリ、model は `--model` で渡すモデル名（任意）。
export interface AcpBridgeOptions {
  cliEntryPath: string;
  cwd: string;
  model?: string;
}

// 【補足】各種タイムアウト定数（ミリ秒）。
// - ACP_EVENT_LOOP_STALL_RESTART_MS: 子のイベントループが 5 分以上止まったと報告されたら子を SIGKILL して再起動させる閾値。
// - ACP_START_TIMEOUT_MS: ACP initialize の応答待ち上限。
// - ACP_PERMISSION_RESPONSE_TIMEOUT_MS: ユーザーが権限要求に答えない場合、5 分で自動的に cancelled 扱いにする。
export const ACP_EVENT_LOOP_STALL_RESTART_MS = 5 * 60 * 1000;
export const ACP_START_TIMEOUT_MS = 30 * 1000;
/**
 * Bound for the session-scoped channel_loop MCP runtime add/remove. The add is
 * not a local write: the child discovers the server inside the call and drives
 * `initialize`/`tools/list` back into this bridge, so a stalled child would
 * otherwise hang session creation (and with it every later message for that
 * chat) with no stderr line.
 *
 * 日本語
 * セッション単位の channel_loop MCP の runtime-add / runtime-remove にかける時間上限。add はローカルな書き込みではない:
 * 子はその呼び出しの中でサーバーを発見し、`initialize` / `tools/list` をこのブリッジへ逆方向に送ってくる。
 * そのため子が詰まると、上限が無ければセッション作成（ひいてはそのチャットの以後の全メッセージ）が
 * stderr に何も出さないまま止まってしまう。
 */
export const CHANNEL_TOOL_BIND_TIMEOUT_MS = 30 * 1000;
export const ACP_PERMISSION_RESPONSE_TIMEOUT_MS = 5 * 60 * 1000;
// 【補足】子の stderr に出る性能ログ（packages/cli/src/acp-integration/acpAgent.ts が出力する
// "[perf] acp agent event loop stall: max=XXXms"）から停止時間を取り出す正規表現。`m` フラグで行頭 ^ を各行に適用する。
const ACP_EVENT_LOOP_STALL_RE =
  /^\[perf\] acp agent event loop stall: max=(\d+(?:\.\d+)?)ms/m;

/**
 * Read a command's aliases off a raw wire `available_commands_update` entry. ACP
 * carries them in `_meta` (its only extension point); a top-level `altNames` is
 * also accepted for forward-compat. Returns undefined when absent so the field
 * stays optional and entries without aliases are left byte-identical.
 *
 * 日本語
 * ワイヤー上の生の `available_commands_update` エントリーから、コマンドの別名を読み取る。ACP では別名は
 * `_meta`（ACP 唯一の拡張ポイント）に入っているが、前方互換のためトップレベルの `altNames` も受け付ける。
 * 無い場合は undefined を返すので、フィールドは省略可能のままとなり、別名の無いエントリーはバイト単位で元のまま残る。
 * 【補足】優先順位はトップレベル `altNames` → `_meta.altNames`。文字列以外の要素は除外し、空なら undefined。
 * `(n): n is string => ...` は型ガード（type predicate）で、filter 後の配列型を string[] に絞り込む。
 */
export function readAvailableCommandAltNames(
  raw: unknown,
): string[] | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const record = raw as Record<string, unknown>;
  const meta = record['_meta'];
  const fromMeta =
    typeof meta === 'object' && meta !== null
      ? (meta as Record<string, unknown>)['altNames']
      : undefined;
  const source = Array.isArray(record['altNames'])
    ? record['altNames']
    : Array.isArray(fromMeta)
      ? fromMeta
      : undefined;
  if (!source) return undefined;
  const names = source.filter((n): n is string => typeof n === 'string');
  return names.length > 0 ? names : undefined;
}

// 【補足】EventEmitter を継承し（Node の標準イベント機構。Java の Observer パターン相当）、
// ChannelAgentBridge インターフェースを実装する。チャネル（ChannelBase）は on('textChunk' 等) でイベントを購読する。
// 状態はほぼすべて sessionId をキーにした Map / Set で持ち、子プロセス終了時と stop() で一括クリアする。
export class AcpBridge extends EventEmitter implements ChannelAgentBridge {
  private child: ChildProcess | null = null;
  private connection: ClientSideConnection | null = null;
  private options: AcpBridgeOptions;
  private _availableCommands: AvailableCommand[] = [];
  // 【補足】channel_loop MCP サーバー本体（ChannelLoopTools.ts）。最初のツール/ハンドラー登録時に遅延生成される。
  private channelLoopMcpServer: ChannelLoopMcpServer | undefined;
  private readonly channelLoopToolHandlers: ChannelLoopToolHandler[] = [];
  private readonly channelTools: ChannelToolDefinition[] = [];
  /** Channel instance that owns each session, for adapter-tool scoping. （アダプターツールの公開範囲を決めるための、各セッションを所有するチャネルインスタンス） */
  private readonly sessionOwners = new Map<string, string>();
  // 【補足】このブリッジが newSession / loadSession で作成・再開したセッション ID の集合。
  // 未知のセッションへの操作（btw、ターン途中メッセージ、drain 等）を拒否するための台帳。
  private readonly knownSessionIds = new Set<string>();
  // 【補足】セッションごとのバインディングトークン（呼び出し側が渡す任意のオブジェクト）。discardSession() で
  // 期待トークンと一致したときだけ破棄することで、同じ ID で再作成された新しい紐付けを古い破棄要求が消さないようにする。
  private readonly sessionBindingTokens = new Map<string, object | undefined>();
  // 【補足】セッション → (toolCallId → ツール種別 kind)。tool_call_update には kind が省略されることがあるため、
  // 最初の tool_call で見た kind を覚えておき、後続の更新イベントにも補完する。完了/失敗で削除する。
  private readonly toolCallKindsBySession = new Map<
    string,
    Map<string, string>
  >();
  /**
   * Text queued by `queueMidTurnMessage` and handed to the ACP child on its
   * next `craft/drainMidTurnQueue`, when the child asks between tool batches.
   * A drain consumes at most `MID_TURN_DRAIN_BATCH` per response; whatever the
   * owning turn never drained is taken back by the channel at the turn boundary
   * (`takeUndrainedMidTurnMessages`) and replayed as a new turn. Session
   * teardown (discard, process exit, stop) clears it.
   *
   * 日本語
   * `queueMidTurnMessage` でキューに入れられ、子がツール実行バッチの合間に問い合わせてくる次の
   * `craft/drainMidTurnQueue` で ACP 子プロセスに渡されるテキスト。1 回の drain 応答で渡すのは最大
   * `MID_TURN_DRAIN_BATCH` 件。所有ターンが最後まで取り出さなかった分は、ターン境界でチャネルが
   * （`takeUndrainedMidTurnMessages` で）回収し、新しいターンとして再実行する。
   * セッションの後片付け（discard・プロセス終了・stop）でクリアされる。
   */
  private readonly midTurnMessageQueues = new Map<string, string[]>();
  /**
   * Messages the owning turn ended without draining. They belong to that turn,
   * NOT to whatever turn runs next: the channel takes them back at the turn
   * boundary and replays them as a new turn. Held here so a drain request can
   * never leak them into the next turn in the window before that happens.
   *
   * 日本語
   * 所有ターンが取り出さないまま終了したメッセージ。これらはそのターンに属し、次に走るターンのものでは「ない」。
   * チャネルがターン境界で回収して新しいターンとして再実行する。それまでの隙間に drain 要求が来ても
   * 次のターンへ漏れないよう、通常のキューとは別にここで保持する。
   */
  private readonly undrainedMidTurnMessages = new Map<string, string[]>();
  /**
   * Sessions this bridge bound the channel_loop MCP server to. The binding is
   * the session's channel-tool identity: a `client_mcp/message` frame is served
   * only for a session in this ledger, never because the frame names one.
   *
   * 日本語
   * このブリッジが channel_loop MCP サーバーをバインドしたセッションの集合。バインドがそのセッションの
   * チャネルツール上の身元（identity）となる: `client_mcp/message` フレームはこの台帳にあるセッションに対してのみ
   * 処理され、フレームがセッション名を名乗っているという理由だけでは決して処理されない。
   */
  private readonly channelLoopMcpBoundSessions = new Set<string>();
  /**
   * Ownership token of the bind attempt that added each session to the bound
   * ledger. A bind can outlive a discard/reload of its session, so a failed
   * attempt must only release a claim it still owns.
   *
   * 日本語
   * 各セッションをバインド台帳に追加したバインド試行の所有トークン。バインド処理はそのセッションの
   * discard / reload より長生きしうるため、失敗した試行は自分がまだ所有している占有（claim）だけを解放しなければならない。
   * 【補足】トークンには空オブジェクト `{}` を使い、参照の同一性（===）だけで「どの試行のものか」を判定する。
   */
  private readonly channelLoopMcpBindClaims = new Map<string, object>();
  /** In-flight per-session bindings, so one session binds once. （進行中のセッション単位のバインド処理。1 セッションが 1 回だけバインドされるようにする） */
  private readonly channelLoopMcpBindings = new Map<string, Promise<boolean>>();
  // 【補足】ユーザーの応答待ちの権限要求。キーは requestId。resolve は requestPermission() が返した Promise を
  // 解決する関数で、respondToPermission() / タイムアウト / キャンセルのいずれかで呼ばれる。
  // backgroundWorkflowToolCallId はバックグラウンドワークフロー由来の要求のときだけ入る。
  private readonly pendingPermissions = new Map<
    string,
    {
      sessionId: string;
      backgroundWorkflowToolCallId?: string;
      resolve: (response: RequestPermissionResponse) => void;
      timeout: ReturnType<typeof setTimeout>;
    }
  >();

  constructor(options: AcpBridgeOptions) {
    super();
    this.options = options;
  }

  get availableCommands(): AvailableCommand[] {
    return this._availableCommands;
  }

  // 【補足】子プロセスを起動して ACP 接続を確立する。手順:
  //   1. プライベート親ケイパビリティ用のランダムトークンを生成
  //   2. 現在の Node 実行ファイルで `<cliEntryPath> --acp [--model X]` を spawn（トークンは環境変数で渡す）
  //   3. stderr の転送と、子の終了時の状態クリア＋'disconnected' イベントを設定
  //   4. 1 秒待って起動失敗していないか確認
  //   5. stdin/stdout を Web Streams に変換し NDJSON の ACP 接続（ClientSideConnection）を作る
  //   6. initialize を送り（トークンを `_meta` にも載せる）、30 秒以内に応答が無ければ stop() して例外
  async start(): Promise<void> {
    const { cliEntryPath, cwd } = this.options;
    // Private-parent capability: marks this bridge as a trusted ACP parent of
    // the spawned child so trusted prompt metadata (e.g. the classifier's
    // display projection) survives the child's untrusted-caller strip.
    // プライベート親ケイパビリティ: このブリッジを spawn した子の「信頼された ACP 親」として示し、
    // 信頼された prompt メタデータ（例: 分類器の表示用射影）が、子による信頼されない呼び出し元向けの除去処理を通り抜けられるようにする。
    const privateParentCapability = randomBytes(32).toString('base64url');

    // 【補足】親プロセスの Node オプション（execArgv）を引き継ぐが、`--inspect` / `--inspect-brk` だけは除く
    // （子がデバッグポートを奪い合って起動に失敗するのを防ぐため【推測】）。
    const args = [
      ...process.execArgv.filter((a) => !/^--inspect(-brk)?($|=)/.test(a)),
      cliEntryPath,
      '--acp',
    ];
    if (this.options.model) {
      args.push('--model', this.options.model);
    }

    // 【補足】QWEN_CODE_DISABLE_CRON=1 で子側の cron（定期実行）を無効化する。チャネルの定期実行は
    // channel_loop ツール経由で親（チャネル側スケジューラー）が管理するため【推測】。shell: false でシェルを介さず直接起動する。
    this.child = spawn(process.execPath, args, {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        QWEN_CODE_DISABLE_CRON: '1',
        [ACP_PRIVATE_PARENT_CAPABILITY_ENV]: privateParentCapability,
      },
      shell: false,
    });

    // 【補足】子の stderr は制御文字を除去・4096 文字に切り詰めて親の stderr に転送し、
    // 同時にイベントループ停止ログを監視する（maybeKillOnEventLoopStall）。
    this.child.stderr?.on('data', (data: Buffer) => {
      const msg = data.toString().trim();
      if (msg) {
        process.stderr.write(`[AcpBridge] ${sanitizeLogText(msg, 4096)}\n`);
        this.maybeKillOnEventLoopStall(msg);
      }
    });

    this.child.on('exit', (code, signal) => {
      process.stderr.write(
        `[AcpBridge] Process exited (code=${code}, signal=${signal})\n`,
      );
      // Do not emit sessionDied here: a full ACP process exit is handled by
      // channel start crash recovery, which reloads the persisted sessions.
      // ここでは sessionDied を emit しない: ACP プロセス全体の終了は、チャネル起動処理のクラッシュ復旧
      // （永続化済みセッションを再読み込みする）が扱うため。
      // 【補足】待機中の権限要求はすべて cancelled で解決し、セッション単位の状態を全消去してから 'disconnected' を通知する。
      this.resolvePendingPermissions();
      this.knownSessionIds.clear();
      this.sessionBindingTokens.clear();
      this.midTurnMessageQueues.clear();
      this.undrainedMidTurnMessages.clear();
      this.sessionOwners.clear();
      this.channelLoopMcpBoundSessions.clear();
      this.channelLoopMcpBindClaims.clear();
      this.channelLoopMcpBindings.clear();
      this.toolCallKindsBySession.clear();
      this.connection = null;
      this.child = null;
      this.emit('disconnected', code, signal);
    });

    // Give the process a moment to start
    // プロセスが起動するまで少し（1 秒）待つ
    await new Promise((resolve) => setTimeout(resolve, 1000));

    if (!this.child || this.child.killed) {
      throw new Error('ACP process failed to start');
    }

    // 【補足】ACP SDK は Web Streams API を前提とするため、Node のストリームを Readable.toWeb / Writable.toWeb で変換する。
    // `!` は非 null アサーション（stdio: 'pipe' なので stdout/stdin は必ず存在する）。
    // ndJsonStream は 1 行 1 JSON（NDJSON）で JSON-RPC メッセージを読み書きするストリームを作る。
    const stdout = Readable.toWeb(
      this.child.stdout!,
    ) as ReadableStream<Uint8Array>;
    const stdin = Writable.toWeb(this.child.stdin!) as WritableStream;
    const stream = ndJsonStream(stdin, stdout);

    // 【補足】ClientSideConnection の第 1 引数は「エージェント（子）から呼ばれる側」のハンドラー群を返すファクトリー。
    // - sessionUpdate: ストリーミング中のテキスト・ツール呼び出し等の通知 → handleSessionUpdate()
    // - requestPermission: ツール実行の許可要求 → チャネルのユーザーに問い合わせる
    // - extMethod: ACP 標準外の拡張メソッド（client_mcp/message、drain 等）→ handleExtMethod()
    // - extNotification: 拡張通知は無視する
    this.connection = new ClientSideConnection(
      (): Client => ({
        sessionUpdate: (params: SessionNotification): Promise<void> => {
          this.handleSessionUpdate(params);
          return Promise.resolve();
        },

        requestPermission: async (
          params: RequestPermissionRequest,
        ): Promise<RequestPermissionResponse> => this.requestPermission(params),

        extMethod: async (
          method: string,
          params: Record<string, unknown>,
        ): Promise<Record<string, unknown>> =>
          this.handleExtMethod(method, params),

        extNotification: async (): Promise<void> => {},
      }),
      stream,
    );

    try {
      await withTimeout(
        this.connection.initialize({
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {},
          _meta: {
            [ACP_PRIVATE_PARENT_CAPABILITY_META_KEY]: privateParentCapability,
          },
        }),
        ACP_START_TIMEOUT_MS,
        `ACP initialization timed out after ${ACP_START_TIMEOUT_MS}ms`,
      );
    } catch (error) {
      this.stop();
      throw error;
    }
  }

  // 【補足】channel_loop ツール（ループ作成/一覧/キャンセル）のハンドラーを登録する。同一ハンドラーの二重登録は無視。
  // 登録後に MCP サーバーを用意し、既に存在する全セッションにもサーバーをバインドする（後から登録されても既存セッションで使えるように）。
  // registerChannelTool() も同じ流れで、アダプター固有ツール（例: QQChannel.ts のプラットフォーム操作）を追加する。
  registerChannelLoopToolHandler(handler: ChannelLoopToolHandler): void {
    if (!this.channelLoopToolHandlers.includes(handler)) {
      this.channelLoopToolHandlers.push(handler);
    }
    this.ensureChannelToolServer();
    this.bindKnownSessions();
  }

  registerChannelTool(tool: ChannelToolDefinition): void {
    if (!this.addChannelTool(tool)) return;
    this.ensureChannelToolServer();
    this.bindKnownSessions();
  }

  /**
   * Shared registration guard: one tool per name per owning channel, and never
   * a name the built-in channel_loop_* tools already own. Two instances of the
   * same channel type register the same names, so the owner scopes the entry
   * instead of the second registration being dropped.
   *
   * 日本語
   * 登録時の共通ガード: 所有チャネルごとに同名ツールは 1 つまで、かつ組み込みの channel_loop_* ツールが
   * 既に使っている名前は決して使わせない。同じ種類のチャネルのインスタンスが 2 つあると同じ名前を登録するため、
   * 2 件目の登録を捨てるのではなく owner でエントリーを区別する。
   * 【補足】戻り値 true = 追加した、false = 拒否した（理由は stderr に出力）。
   */
  private addChannelTool(tool: ChannelToolDefinition): boolean {
    if (
      CHANNEL_LOOP_MCP_TOOLS.some((loopTool) => loopTool.name === tool.name)
    ) {
      process.stderr.write(
        `[AcpBridge] Channel tool "${sanitizeLogText(tool.name, 64)}" ignored: name is reserved for the built-in channel loop tools\n`,
      );
      return false;
    }
    if (
      this.channelTools.some(
        (existing) =>
          existing.name === tool.name && existing.owner === tool.owner,
      )
    ) {
      process.stderr.write(
        `[AcpBridge] Channel tool "${sanitizeLogText(tool.name, 64)}" ignored: already registered for owner "${sanitizeLogText(tool.owner ?? '', 64)}"\n`,
      );
      return false;
    }
    this.channelTools.push(tool);
    return true;
  }

  /**
   * Adapter tools one bound session may see. Visibility follows the session's
   * channel: a session this bridge bound the server to sees its owner's tools
   * plus the ownerless ones; a session that never bound it sees nothing.
   *
   * 日本語
   * あるバインド済みセッションに見せてよいアダプターツールの一覧。可視性はセッションのチャネルに従う:
   * このブリッジがサーバーをバインドしたセッションには、所有チャネルのツールと owner 無しのツールが見え、
   * 一度もバインドしていないセッションには何も見えない。
   * 【補足】ChannelLoopMcpServer の extraTools コールバック（ensureChannelToolServer 参照）として tools/list 時に呼ばれる。
   */
  private channelToolsForSession(sessionId: string): ChannelToolDefinition[] {
    if (
      sessionId.length === 0 ||
      !this.channelLoopMcpBoundSessions.has(sessionId)
    ) {
      return [];
    }
    return selectChannelToolsForSession(
      this.channelTools,
      this.sessionOwners.get(sessionId),
    );
  }

  /**
   * Channel-tool identity for one `client_mcp/message` frame. The frame's
   * `sessionId` is a carrier, not a credential: it resolves only when this
   * bridge itself bound the channel_loop server to that session, so an id the
   * bridge never bound resolves to nothing and no channel tool can run.
   *
   * This is a membership check, not a transport check: every id in the bound
   * ledger resolves, so a bound session that named another bound session would
   * be treated as that one. The child injects the id into its own reverse
   * frames and the model cannot set it, which is what makes the ledger — not
   * the frame — the authority on which chat a call may touch.
   *
   * 日本語
   * `client_mcp/message` フレーム 1 つに対するチャネルツール上の身元を決める。フレームの `sessionId` は
   * 単なる運び手（carrier）であって資格情報（credential）ではない: このブリッジ自身が channel_loop サーバーを
   * そのセッションにバインドした場合にのみ解決されるので、ブリッジが一度もバインドしていない ID は何にも解決されず、
   * どのチャネルツールも実行できない。
   *
   * これはメンバーシップの確認であって、トランスポートの確認ではない: バインド台帳にある ID はすべて解決されるので、
   * あるバインド済みセッションが別のバインド済みセッションの ID を名乗れば、そちらとして扱われてしまう。
   * ID は子プロセスが自分の逆方向フレームに注入するもので、モデルが設定することはできない。だからこそ、
   * 呼び出しがどのチャットに触れてよいかの権威はフレームではなく台帳になる。
   * 【補足】セキュリティ上の要点: LLM（モデル）がツール引数で別チャットの ID を指定しても、それはフレームの sessionId には
   * 反映されないため、他チャットへの操作（なりすまし）はできない設計になっている。
   */
  private boundSessionId(params: Record<string, unknown>): string | undefined {
    const sessionId = params['sessionId'];
    return typeof sessionId === 'string' &&
      this.channelLoopMcpBoundSessions.has(sessionId)
      ? sessionId
      : undefined;
  }

  /** Bind the channel_loop server to every session this bridge already knows. （このブリッジが既に知っている全セッションに channel_loop サーバーをバインドする） */
  // 【補足】`void promise` は「結果を待たない（fire-and-forget）」ことを明示する書き方。失敗は registerChannelLoopMcpServer 内でログ済み。
  private bindKnownSessions(): void {
    for (const sessionId of this.knownSessionIds) {
      if (!this.channelLoopMcpBoundSessions.has(sessionId)) {
        void this.registerChannelLoopMcpServer(sessionId);
      }
    }
  }

  // 【補足】channel_loop MCP サーバーを必要時に 1 度だけ生成する（`??=` は左辺が null/undefined のときだけ代入する演算子）。
  // 第 1 引数: ループツール（create/list/cancel）の実処理。セッションに応じたハンドラーへ委譲する。
  // 第 2 引数: extraTools = そのセッションに見せるアダプターツール、loopToolsEnabled = ループハンドラーが 1 つ以上あるときだけループツールを公開。
  private ensureChannelToolServer(): ChannelLoopMcpServer {
    return (this.channelLoopMcpServer ??= new ChannelLoopMcpServer(
      {
        create: (sessionId, input) =>
          this.resolveChannelLoopToolHandler(sessionId).create(
            sessionId,
            input,
          ),
        list: (sessionId) =>
          this.resolveChannelLoopToolHandler(sessionId).list(sessionId),
        cancel: (sessionId, id) =>
          this.resolveChannelLoopToolHandler(sessionId).cancel(sessionId, id),
      },
      {
        extraTools: (sessionId) => this.channelToolsForSession(sessionId),
        loopToolsEnabled: () => this.channelLoopToolHandlers.length > 0,
      },
    ));
  }

  // 【補足】セッションの承認モード（ツール実行時の確認の厳しさ）を ACP の setSessionMode で適用する。
  // 失敗した場合は中途半端なセッションを残さないよう子側でセッションを閉じてから（閉じる失敗はログのみ）、元のエラーを再送出する。
  private async applySessionApprovalMode(
    conn: ClientSideConnection,
    sessionId: string,
    approvalMode: string | undefined,
  ): Promise<void> {
    if (!approvalMode) return;
    try {
      await conn.setSessionMode({ sessionId, modeId: approvalMode });
    } catch (error) {
      await conn
        .extMethod('qwen/control/session/close', { sessionId })
        .catch((closeError: unknown) => {
          process.stderr.write(
            `[AcpBridge] Failed to close session ${sanitizeLogText(sessionId, 128)} after approval mode error: ${sanitizeLogText(closeError instanceof Error ? closeError.message : String(closeError), 512)}\n`,
          );
        });
      throw error;
    }
  }

  // 【補足】新規セッションを作成する（packages/channels/base/src/SessionRouter.ts がチャットごとのセッションを用意するときに呼ぶ）。
  // 手順: ACP newSession → 承認モード適用 → 既知セッション・バインディングトークン・所有チャネルを記録 →
  // channel_loop MCP サーバーをバインド（完了まで待つ）→ セッション ID を返す。
  // mcpServers: [] … チャネル用の MCP はこの後 runtime-add でセッション単位に追加するため、作成時は空。
  // loadSession() は ACP の unstable_resumeSession で既存セッションを再開する以外は同じ流れ。
  async newSession(
    cwd: string,
    options?: ChannelAgentBridgeSessionOptions,
    bindingToken?: object,
  ): Promise<string> {
    const conn = this.ensureConnection();
    const response = await conn.newSession({ cwd, mcpServers: [] });
    await this.applySessionApprovalMode(
      conn,
      response.sessionId,
      options?.approvalMode,
    );
    this.knownSessionIds.add(response.sessionId);
    this.sessionBindingTokens.set(response.sessionId, bindingToken);
    if (options?.sourceId) {
      this.sessionOwners.set(response.sessionId, options.sourceId);
    }
    await this.registerChannelLoopMcpServer(response.sessionId);
    return response.sessionId;
  }

  async loadSession(
    sessionId: string,
    cwd: string,
    options?: ChannelAgentBridgeSessionOptions,
    bindingToken?: object,
  ): Promise<string> {
    const conn = this.ensureConnection();
    await conn.unstable_resumeSession({
      sessionId,
      cwd,
      mcpServers: [],
    });
    await this.applySessionApprovalMode(conn, sessionId, options?.approvalMode);
    this.knownSessionIds.add(sessionId);
    this.sessionBindingTokens.set(sessionId, bindingToken);
    if (options?.sourceId) {
      this.sessionOwners.set(sessionId, options.sourceId);
    }
    await this.registerChannelLoopMcpServer(sessionId);
    return sessionId;
  }

  // 【補足】ユーザーのメッセージを 1 ターン分送信し、エージェントの最終返信テキストを返す（ChannelBase から呼ばれる）。
  // 流れ:
  //   1. 前ターンの取り残しメッセージを破棄、未バインドなら channel_loop MCP のバインドを再試行（待たない）
  //   2. textChunk / slashCommandOutput / turnNotice / responseBoundary のリスナーを一時的に登録して本文を収集
  //      （responseBoundary が来ると、それまでの本文を捨てる = ツール呼び出し前の途中発話ではなく最後の応答だけを返す）
  //   3. 画像 + テキストのプロンプトを `_meta` 付きで conn.prompt() に送り、ターン終了まで await
  //   4. 返信本文を決める: per_task モードなら `_meta` のタスク結果、そうでなければ収集したチャンク（無ければスラッシュコマンド出力）
  //   5. turnNotice があれば本文の先頭に付ける
  //   6. finally でリスナーを外し、取り出されなかったターン途中メッセージを「回収待ち」に移す
  async prompt(
    sessionId: string,
    text: string,
    options?: ChannelAgentBridgePromptOptions,
  ): Promise<string> {
    const conn = this.ensureConnection();
    // A new turn must never inherit text the previous turn left queued: the
    // channel takes undrained messages at the turn boundary, so anything still
    // here was abandoned and is dropped rather than read as this turn's input.
    // 新しいターンが前ターンの残したキュー済みテキストを引き継いではならない: チャネルはターン境界で
    // 取り出されなかったメッセージを回収するので、ここにまだ残っているものは放棄されたものとみなし、
    // このターンの入力として読まずに破棄する。
    this.dropStaleUndrainedMidTurnMessages(sessionId);
    // A binding skipped at session creation (MCP budget, one transient
    // runtime-add failure) must not cost the session every channel tool for its
    // lifetime. Retry it on the next turn, fire-and-forget so a slow or skipped
    // bind never delays the prompt; registerChannelLoopMcpServer is idempotent
    // and deduplicates concurrent attempts.
    // セッション作成時にスキップされたバインド（MCP の予算超過や一時的な runtime-add 失敗）のせいで、
    // そのセッションが生涯すべてのチャネルツールを失ってはならない。次のターンで再試行するが、遅い・スキップされた
    // バインドがプロンプトを遅らせないよう結果は待たない（fire-and-forget）。registerChannelLoopMcpServer は
    // 冪等（idempotent）で、同時の試行も重複排除する。
    if (
      this.knownSessionIds.has(sessionId) &&
      !this.channelLoopMcpBoundSessions.has(sessionId)
    ) {
      void this.registerChannelLoopMcpServer(sessionId);
    }

    const chunks: string[] = [];
    let slashCommandOutput = '';
    // A turn notice rides the reply, so it keeps its own buffer that response
    // boundaries never clear.
    // ターン通知は返信に添えて届けるものなので、レスポンス境界でクリアされない専用バッファに保持する。
    let turnNotice = '';
    // 【補足】以下のリスナーは他セッションのイベントも受け取るため、sid === sessionId で自セッション分だけを拾う。
    // スラッシュコマンド出力は「最後の 1 件」で上書きする（連結しない）。
    const onChunk = (sid: string, chunk: string) => {
      if (sid === sessionId) chunks.push(chunk);
    };
    const onSlashCommandOutput = (sid: string, chunk: string) => {
      if (sid === sessionId) slashCommandOutput = chunk;
    };
    const onTurnNotice = (sid: string, notice: string) => {
      if (sid === sessionId) turnNotice = notice;
    };
    const clearChunks = (sid: string) => {
      if (sid === sessionId) {
        chunks.length = 0;
        slashCommandOutput = '';
      }
    };
    this.on('textChunk', onChunk);
    this.on('slashCommandOutput', onSlashCommandOutput);
    this.on('turnNotice', onTurnNotice);
    this.on('responseBoundary', clearChunks);

    // 【補足】ACP のプロンプトはコンテンツブロックの配列。画像ブロック（base64）を先に並べ、最後にテキストを置く。
    const prompt: Array<Record<string, unknown>> = [];
    for (const image of resolvePromptImages(options)) {
      prompt.push({
        type: 'image',
        data: image.data,
        mimeType: image.mimeType,
      });
    }
    prompt.push({ type: 'text', text });

    // 【補足】`_meta` に載せる内容:
    // - CHANNEL_PROMPT_META_KEY: チャネル経由のターンであることの印（子はプライベート親ケイパビリティで信頼を確認する）
    // - workflowOrigin / outputMode / displayText: 指定されたときだけ条件付きスプレッドで追加する
    // `prompt as Array<{ type: 'text'; ... }>` は SDK の型に合わせるための型アサーション（実際には画像ブロックも含む）。
    try {
      const result = await conn.prompt({
        sessionId,
        prompt: prompt as Array<{ type: 'text'; text: string }>,
        _meta: {
          [CHANNEL_PROMPT_META_KEY]: true,
          ...(options?.workflowOrigin
            ? { [CHANNEL_WORKFLOW_ORIGIN_META_KEY]: options.workflowOrigin }
            : {}),
          ...(options?.outputMode === 'per_task'
            ? { [CHANNEL_OUTPUT_MODE_META_KEY]: 'per_task' }
            : {}),
          ...(options?.displayText !== undefined
            ? {
                [CHANNEL_PROMPT_DISPLAY_TEXT_META_KEY]: options.displayText,
              }
            : {}),
        },
      });
      // 【補足】per_task モードでキャンセルされたターンは、部分的な本文を返さず専用エラーで呼び出し側に知らせる。
      if (
        options?.outputMode === 'per_task' &&
        result?.stopReason === 'cancelled'
      ) {
        throw new ChannelPromptCancelledError();
      }
      const taskResult = result?._meta?.[CHANNEL_TASK_RESULT_META_KEY];
      if (options?.outputMode === 'per_task') {
        options.onTaskResult?.({
          partial:
            result?._meta?.[CHANNEL_TASK_RESULT_PARTIAL_META_KEY] === true,
        });
      }
      const body =
        options?.outputMode === 'per_task' &&
        typeof taskResult === 'string' &&
        taskResult.trim()
          ? taskResult
          : chunks.join('') || slashCommandOutput;
      return turnNotice && body
        ? `${turnNotice}\n\n${body}`
        : turnNotice || body;
    } finally {
      this.off('textChunk', onChunk);
      this.off('slashCommandOutput', onSlashCommandOutput);
      this.off('turnNotice', onTurnNotice);
      this.off('responseBoundary', clearChunks);
      // The turn boundary: anything still queued belongs to THIS turn and must
      // not be read by the next one. Hand it back through the settled slot so
      // the channel can replay it as its own turn (the drain response can no
      // longer return it).
      // ターン境界: まだキューに残っているものはすべて「このターン」に属し、次のターンに読まれてはならない。
      // 確定済み（settled）スロットに移して渡し、チャネルが独立したターンとして再実行できるようにする
      // （drain 応答ではもう返せないため）。
      this.settleUndrainedMidTurnQueue(sessionId);
    }
  }

  // 【補足】実行中ターンを止めずに横道の質問（BTW）を子へ投げる。未知セッションは即エラー。
  // AbortSignal で呼び出し側から中断でき（withAbortSignal）、応答の sessionId 不一致や answer の型不正は
  // 不正応答として例外にする（別セッションの回答を誤って返さないための検証）。
  async btw(
    sessionId: string,
    question: string,
    signal?: AbortSignal,
  ): Promise<ChannelBtwResult> {
    if (!this.knownSessionIds.has(sessionId)) {
      throw new Error(`Unknown ACP session ${sessionId}`);
    }
    if (signal?.aborted) {
      throw createAbortError();
    }
    const response = await withAbortSignal(
      this.ensureConnection().extMethod(CHANNEL_BTW_METHOD, {
        sessionId,
        question,
      }),
      signal,
    );
    if (
      response['sessionId'] !== sessionId ||
      (response['answer'] !== null && typeof response['answer'] !== 'string')
    ) {
      throw new Error('Invalid BTW response from ACP agent');
    }
    return {
      sessionId,
      answer: response['answer'] as string | null,
    };
  }

  // 【補足】実行中ターンをキャンセルする。成否にかかわらず finally で、そのセッションの待機中権限要求のうち
  // バックグラウンドワークフロー由来でないもの（toolCallId が無いもの）だけを cancelled で解決する。
  // バックグラウンドワークフローの承認は前景ターンのキャンセルとは独立して生き続けるため残す【推測】。
  async cancelSession(sessionId: string): Promise<void> {
    const conn = this.ensureConnection();
    try {
      await conn.cancel({ sessionId });
    } finally {
      this.resolvePendingPermissions(sessionId, (toolCallId) => !toolCallId);
    }
  }

  // 【補足】実行中ターンへの追加メッセージをキューに入れる（ChannelBase から呼ばれる）。
  // 判定順: 空白のみ → 未知セッション → 件数/合計文字数の上限超過。いずれかに該当すれば accepted: false を返し、
  // 代替配送は呼び出し側に任せる。受け付けた場合は子の次の drain 要求（handleExtMethod）で渡される。
  queueMidTurnMessage(sessionId: string, text: string): MidTurnQueueReceipt {
    // A blank entry would make the child treat the whole drain as malformed
    // (it rejects whitespace-only messages), so it never enters the queue.
    // 空のエントリーがあると、子は drain 全体を不正とみなす（空白のみのメッセージを拒否する）ため、キューには決して入れない。
    if (!text.trim()) return { accepted: false, reason: 'blank' };
    if (!this.knownSessionIds.has(sessionId)) {
      return { accepted: false, reason: 'unknown-session' };
    }
    const queue = this.midTurnMessageQueues.get(sessionId) ?? [];
    const queuedChars = queue.reduce((total, item) => total + item.length, 0);
    if (
      queue.length >= MID_TURN_QUEUE_MAX_MESSAGES ||
      queuedChars + text.length > MID_TURN_QUEUE_MAX_CHARS
    ) {
      // Reject rather than truncate: a half instruction can steer the running
      // turn wrong. The bridge does NOT know whether the caller can still
      // deliver the text (it owns a bounded fallback and may replay it next
      // turn), so only report the refusal here; the CALLER's log states the
      // outcome. Never log the message bytes: the queue carries private chat
      // text, and the sanitizer only strips controls — it does not redact.
      // 切り詰めずに拒否する: 半端な指示は実行中のターンを誤った方向へ導きかねない。ブリッジは呼び出し側が
      // まだそのテキストを届けられるか（呼び出し側は上限付きのフォールバックを持ち、次のターンで再実行するかもしれない）を
      // 知らないので、ここでは拒否したことだけを報告し、結果は「呼び出し側」のログが述べる。メッセージ本文は決してログに出さない:
      // キューには非公開のチャット本文が入っており、サニタイザーは制御文字を除くだけで秘匿化（redact）はしないため。
      process.stderr.write(
        `[AcpBridge] Mid-turn queue at capacity for session ${sanitizeLogText(sessionId, 128)} (reason=capacity, queue=${queue.length}/${MID_TURN_QUEUE_MAX_MESSAGES} messages, ${queuedChars}/${MID_TURN_QUEUE_MAX_CHARS} chars); caller owns fallback (${text.length} chars)\n`,
      );
      return { accepted: false, reason: 'capacity' };
    }
    queue.push(text);
    this.midTurnMessageQueues.set(sessionId, queue);
    return { accepted: true };
  }

  // 【補足】ターン終了後にチャネル（ChannelBase）が呼び、取り出されなかったメッセージを回収する。
  // 回収済みスロット（settled）＋まだキューにある分（queued）の順で連結して返し、両方を空にする。
  // dropMidTurnMessages() はターンがキャンセルされたときに両方を単に捨てる版。
  takeUndrainedMidTurnMessages(sessionId: string): string[] {
    const settled = this.undrainedMidTurnMessages.get(sessionId) ?? [];
    // A message accepted in the window between the turn settling and the
    // channel taking back ownership still belongs to that turn, so it is
    // included rather than left for the next drain.
    // ターンの確定からチャネルが所有権を取り戻すまでの隙間に受け付けたメッセージも、そのターンに属するので、
    // 次の drain に残さずここに含める。
    const queued = this.midTurnMessageQueues.get(sessionId) ?? [];
    if (settled.length === 0 && queued.length === 0) return [];
    this.undrainedMidTurnMessages.delete(sessionId);
    this.midTurnMessageQueues.delete(sessionId);
    return [...settled, ...queued];
  }

  dropMidTurnMessages(sessionId: string): void {
    this.undrainedMidTurnMessages.delete(sessionId);
    this.midTurnMessageQueues.delete(sessionId);
  }

  // 【補足】prompt() の finally から呼ばれる。キューに残った分を「回収待ち」（undrainedMidTurnMessages）へ移す。
  // これ以降、子の drain 要求ではこれらは返らない（次ターンへの漏れ防止）。
  private settleUndrainedMidTurnQueue(sessionId: string): void {
    const queued = this.midTurnMessageQueues.get(sessionId);
    if (!queued || queued.length === 0) return;
    this.midTurnMessageQueues.delete(sessionId);
    const settled = this.undrainedMidTurnMessages.get(sessionId);
    this.undrainedMidTurnMessages.set(
      sessionId,
      settled ? [...settled, ...queued] : queued,
    );
  }

  // 【補足】prompt() の冒頭で呼ばれる。チャネルが回収しなかった「回収待ち」メッセージは放棄されたとみなして捨て、件数だけログに残す。
  private dropStaleUndrainedMidTurnMessages(sessionId: string): void {
    const settled = this.undrainedMidTurnMessages.get(sessionId);
    if (!settled || settled.length === 0) return;
    this.undrainedMidTurnMessages.delete(sessionId);
    process.stderr.write(
      `[AcpBridge] Dropped ${settled.length} undrained mid-turn message(s) for session ${sanitizeLogText(sessionId, 128)}: the channel never took them back\n`,
    );
  }

  // 【補足】ブリッジが持つセッションを破棄する。
  //   1. expectedBindingToken が指定され、現在のトークンと一致しなければ何もしない（別の紐付けで再作成済みの場合を守る）
  //   2. 未知セッションなら何もしない（knownSessionIds.delete の戻り値で判定）
  //   3. セッション単位の状態を全部消し、待機中の権限要求を cancelled で解決
  //   4. 接続中なら、バインド済みだった channel_loop MCP を子から外し、子側のセッションを閉じる
  async discardSession(
    sessionId: string,
    expectedBindingToken?: object,
  ): Promise<void> {
    if (
      expectedBindingToken !== undefined &&
      this.sessionBindingTokens.get(sessionId) !== expectedBindingToken
    ) {
      return;
    }
    if (!this.knownSessionIds.delete(sessionId)) return;
    this.sessionBindingTokens.delete(sessionId);
    this.midTurnMessageQueues.delete(sessionId);
    this.undrainedMidTurnMessages.delete(sessionId);
    this.sessionOwners.delete(sessionId);
    this.toolCallKindsBySession.delete(sessionId);
    this.channelLoopMcpBindings.delete(sessionId);
    this.channelLoopMcpBindClaims.delete(sessionId);
    const wasBound = this.channelLoopMcpBoundSessions.delete(sessionId);
    this.resolvePendingPermissions(sessionId);

    const conn = this.connection;
    if (!conn || !this.isConnected) return;
    if (wasBound) {
      await this.removeChannelLoopMcpServer(conn, sessionId);
    }
    await conn.extMethod('qwen/control/session/close', { sessionId });
  }

  // 【補足】チャネルのユーザーが権限要求に回答したときに呼ばれる。待機中の要求があればタイマーを止め、
  // requestPermission() の Promise を解決して（＝子へ ACP 応答が返る）'permissionResolved' を通知する。
  // 既にタイムアウト・キャンセル済みなら false。
  async respondToPermission(
    requestId: string,
    response: RequestPermissionResponse,
  ): Promise<boolean> {
    const pending = this.pendingPermissions.get(requestId);
    if (!pending) {
      return false;
    }
    clearTimeout(pending.timeout);
    this.pendingPermissions.delete(requestId);
    pending.resolve(response);
    this.emit('permissionResolved', {
      requestId,
      outcome: response.outcome,
    });
    return true;
  }

  // 【補足】ブリッジを停止する。全状態をクリアして子プロセスを kill（既定は SIGTERM）する。
  // 子の 'exit' ハンドラーでも同様のクリアが走るが、二重に行っても害は無い。
  stop(): void {
    this.resolvePendingPermissions();
    this.knownSessionIds.clear();
    this.sessionBindingTokens.clear();
    this.midTurnMessageQueues.clear();
    this.undrainedMidTurnMessages.clear();
    this.sessionOwners.clear();
    this.channelLoopMcpBoundSessions.clear();
    this.channelLoopMcpBindClaims.clear();
    this.channelLoopMcpBindings.clear();
    this.toolCallKindsBySession.clear();
    if (this.child) {
      this.child.kill();
      this.child = null;
    }
    this.connection = null;
  }

  // 【補足】子プロセスが存在し、kill されておらず、まだ終了コードを持たない（生きている）ときだけ接続中とみなす。
  get isConnected(): boolean {
    return (
      this.child !== null && !this.child.killed && this.child.exitCode === null
    );
  }

  // 【補足】子からの session/update 通知を種類（update.sessionUpdate）ごとにチャネル向けイベントへ変換する。
  // - agent_message_chunk: アシスタント本文。サブエージェント由来（parentToolCallId あり）は無視。
  //   qwenDiscreteMessage（独立メッセージ）なら、バックグラウンド完了通知 → 'backgroundResponse'、
  //   画像認識ブリッジの通知 → 'textChunk'。通常本文は turnNotice / slashCommandOutput / textChunk に振り分ける。
  // - tool_call / tool_call_update: 'toolCall' イベント。新しいツール呼び出し開始時は responseBoundary も出す。
  // - plan: 計画更新もレスポンス境界として扱う。
  // - available_commands_update: スラッシュコマンド一覧を更新（別名 altNames を補完）。
  // 最後に、種類を問わず生の通知を 'sessionUpdate' として再送出する。
  // 【補足】params を `as unknown as Record<...>` と二段キャストしているのは、SDK の厳密な型を一旦捨てて
  // 未知のフィールド（_meta 等）を自由に読むため（TypeScript では無関係な型への直接キャストはエラーになる）。
  private handleSessionUpdate(params: SessionNotification): void {
    const { sessionId } = params;
    const update = (params as unknown as Record<string, unknown>)['update'] as
      | Record<string, unknown>
      | undefined;
    if (!update) return;

    const type = update['sessionUpdate'] as string;

    switch (type) {
      case 'agent_message_chunk': {
        const meta = update['_meta'] as Record<string, unknown> | undefined;
        if (typeof meta?.['parentToolCallId'] === 'string') {
          break;
        }
        const content = update['content'] as
          | { type?: string; text?: string }
          | undefined;
        if (meta?.['qwenDiscreteMessage'] === true) {
          // 【補足】バックグラウンドタスク完了時にエージェントが自発的に返す応答。書き換え済み（rewritten）や
          // per_task のタスク出力（CHANNEL_TASK_OUTPUT_META_KEY）は別経路で届くため除外する。
          // 本文が空でも turnComplete（ターン完了）の合図なら、チャネルが後処理できるよう emit する。
          if (
            meta['source'] === 'background_notification_response' &&
            meta['rewritten'] !== true &&
            meta[CHANNEL_TASK_OUTPUT_META_KEY] !== true
          ) {
            const context = parseBackgroundResponseContext(
              meta['backgroundTask'],
            );
            if (
              content?.type === 'text' &&
              (content.text || context?.turnComplete)
            ) {
              this.emit(
                'backgroundResponse',
                sessionId,
                content.text ?? '',
                context,
              );
            }
          } else if (
            meta['source'] === 'vision_bridge_notice' &&
            content?.type === 'text' &&
            content.text
          ) {
            this.emit('textChunk', sessionId, content.text);
          }
          break;
        }
        if (content?.type === 'text' && content.text) {
          if (meta?.[CHANNEL_TURN_NOTICE_META_KEY] === true) {
            // Keep notices outside the text buffer cleared by tool boundaries.
            // 通知は、ツール境界でクリアされる本文バッファとは別に保持する。
            this.emit('turnNotice', sessionId, content.text);
            break;
          }
          this.emit(
            meta?.['source'] === 'slash_command'
              ? 'slashCommandOutput'
              : 'textChunk',
            sessionId,
            content.text,
          );
        }
        break;
      }
      case 'tool_call':
      case 'tool_call_update': {
        const toolCallId = (update['toolCallId'] as string) || '';
        if (!toolCallId) break;
        const explicitKind =
          typeof update['kind'] === 'string' ? update['kind'] : '';
        const meta = update['_meta'] as Record<string, unknown> | undefined;
        // 【補足】以下のガードで 'toolCall' を出さずに抜けるケース:
        //   (a) バックグラウンドワークフローの承認対象ツールが完了/失敗 → 対応する待機中の権限要求を自動キャンセル
        //   (b) ライフサイクル情報だけで status も content も無い更新
        //   (c) kind 無しの in_progress でシェル/サブエージェントの進捗だけを運ぶハートビート
        //   (d) kind が明示されず、過去に記録した kind も無い（どのツールか不明）
        if (
          type === 'tool_call_update' &&
          meta?.[BACKGROUND_WORKFLOW_APPROVAL_META_KEY] === true &&
          (update['status'] === 'completed' || update['status'] === 'failed')
        ) {
          this.resolvePendingPermissions(sessionId, (id) => id === toolCallId);
          break;
        }
        if (
          meta?.['toolLifecycle'] !== undefined &&
          update['status'] === undefined &&
          update['content'] === undefined
        )
          break;
        if (
          type === 'tool_call_update' &&
          !explicitKind &&
          update['status'] === 'in_progress' &&
          (meta?.['shellProgress'] !== undefined ||
            meta?.['subagentProgress'] === true)
        ) {
          // Matches the DaemonChannelBridge guard: kindless in_progress frames
          // carrying only shell or subagent progress are heartbeats, not phase
          // changes, and must not restore the slot kind onto the reaction/card.
          // DaemonChannelBridge のガードと同じ: kind を持たず、シェルまたはサブエージェントの進捗だけを運ぶ
          // in_progress フレームはハートビートであってフェーズ変化ではないので、リアクション/カードに
          // 記録済みの kind を復元してはならない。
          break;
        }
        // 【補足】kind の補完: 明示された kind を優先し、無ければ同じ toolCallId で以前記録した kind を使う。
        // 新規 tool_call または kind が明示されたときは記録を更新し、completed/failed になったら記録を消す（メモリリーク防止）。
        let sessionKinds = this.toolCallKindsBySession.get(sessionId);
        const kind = explicitKind || sessionKinds?.get(toolCallId);
        if (!kind) break;
        if (type === 'tool_call' || explicitKind) {
          const kinds = sessionKinds ?? new Map<string, string>();
          kinds.set(toolCallId, kind);
          this.toolCallKindsBySession.set(sessionId, kinds);
          sessionKinds = kinds;
        }
        const event: ToolCallEvent = {
          sessionId,
          toolCallId,
          kind,
          title: (update['title'] as string) || '',
          status: (update['status'] as string) || 'pending',
          rawInput: update['rawInput'] as Record<string, unknown> | undefined,
        };
        if (
          type === 'tool_call' &&
          (event.status === 'pending' || event.status === 'in_progress')
        ) {
          this.emitResponseBoundary(sessionId);
        }
        this.emit('toolCall', event);
        if (event.status === 'completed' || event.status === 'failed') {
          sessionKinds?.delete(toolCallId);
          if (sessionKinds?.size === 0) {
            this.toolCallKindsBySession.delete(sessionId);
          }
        }
        break;
      }
      case 'plan': {
        this.emitResponseBoundary(sessionId);
        break;
      }
      case 'available_commands_update': {
        if (Array.isArray(update['availableCommands'])) {
          this._availableCommands = (
            update['availableCommands'] as AvailableCommand[]
          ).map((cmd) => {
            const altNames = readAvailableCommandAltNames(cmd);
            return altNames ? { ...cmd, altNames } : cmd;
          });
        }
        break;
      }
      default:
        // Ignore other session update types
        // その他のセッション更新種別は無視する
        break;
    }

    this.emit('sessionUpdate', params);
  }

  private ensureConnection(): ClientSideConnection {
    if (!this.connection || !this.isConnected) {
      throw new Error('Not connected to ACP agent');
    }
    return this.connection;
  }

  // 【補足】子からのツール実行許可要求を受け、チャネルのユーザーの回答を待つ Promise を返す（ACP の応答はこの Promise の解決値）。
  //   1. 一意な requestId を採番し、sessionId が無い場合は toolCallId で代用する
  //   2. バックグラウンドワークフロー由来なら toolCallId を控えておく（完了/失敗通知で自動キャンセルするため）
  //   3. 5 分のタイムアウトを設定（期限切れなら cancelled で解決）。timeout.unref() でこのタイマーがプロセス終了を妨げないようにする
  //   4. 前景の要求ならレスポンス境界を出し（それまでの本文を確定）、'permissionRequest' でチャネルに問い合わせる
  // 解決は respondToPermission() / タイムアウト / resolvePendingPermissions() のいずれか。
  private requestPermission(
    request: RequestPermissionRequest,
  ): Promise<RequestPermissionResponse> {
    const requestId = `acp-permission-${randomUUID()}`;
    const sessionId =
      typeof request.sessionId === 'string' && request.sessionId.length > 0
        ? request.sessionId
        : request.toolCall.toolCallId;
    const backgroundWorkflowToolCallId =
      request.toolCall._meta?.[BACKGROUND_WORKFLOW_APPROVAL_META_KEY] === true
        ? request.toolCall.toolCallId
        : undefined;

    return new Promise<RequestPermissionResponse>((resolve) => {
      const timeout = setTimeout(() => {
        const pending = this.pendingPermissions.get(requestId);
        if (!pending) {
          return;
        }
        process.stderr.write(
          `[AcpBridge] permission request ${sanitizeLogText(requestId, 128)} timed out after ${ACP_PERMISSION_RESPONSE_TIMEOUT_MS}ms (session=${sanitizeLogText(pending.sessionId, 128)})\n`,
        );
        this.pendingPermissions.delete(requestId);
        const response: RequestPermissionResponse = {
          outcome: { outcome: 'cancelled' },
        };
        pending.resolve(response);
        this.emit('permissionResolved', {
          requestId,
          outcome: response.outcome,
        });
      }, ACP_PERMISSION_RESPONSE_TIMEOUT_MS);
      timeout.unref?.();
      this.pendingPermissions.set(requestId, {
        sessionId,
        backgroundWorkflowToolCallId,
        resolve,
        timeout,
      });
      if (!backgroundWorkflowToolCallId) this.emitResponseBoundary(sessionId);
      this.emit('permissionRequest', {
        requestId,
        sessionId,
        request,
      });
    });
  }

  private emitResponseBoundary(sessionId: string): void {
    this.emit('responseBoundary', sessionId);
  }

  // 【補足】待機中の権限要求を一括で cancelled として解決する。
  // sessionId 省略時は全セッションが対象。matches は backgroundWorkflowToolCallId を受け取る絞り込み条件（既定は全件）。
  // Map を for...of で回しながら delete しているが、JavaScript の Map は反復中の削除を安全に扱える。
  private resolvePendingPermissions(
    sessionId?: string,
    matches: (
      backgroundWorkflowToolCallId: string | undefined,
    ) => boolean = () => true,
  ): void {
    const response: RequestPermissionResponse = {
      outcome: { outcome: 'cancelled' },
    };
    for (const [requestId, pending] of this.pendingPermissions) {
      if (
        (sessionId !== undefined && pending.sessionId !== sessionId) ||
        !matches(pending.backgroundWorkflowToolCallId)
      ) {
        continue;
      }
      clearTimeout(pending.timeout);
      this.pendingPermissions.delete(requestId);
      pending.resolve(response);
      this.emit('permissionResolved', {
        requestId,
        outcome: response.outcome,
      });
    }
  }

  // 【補足】子の stderr にイベントループ停止ログがあり、停止時間が閾値（5 分）以上なら子を SIGKILL する。
  // 子が終了すると 'exit' → 'disconnected' が発火し、packages/cli/src/commands/channel/start.ts のクラッシュ復旧で
  // 新しいブリッジが作られる（= 実質的な再起動）。
  private maybeKillOnEventLoopStall(stderr: string): void {
    const match = ACP_EVENT_LOOP_STALL_RE.exec(stderr);
    if (!match) return;

    const maxMs = Number(match[1]);
    if (!Number.isFinite(maxMs) || maxMs < ACP_EVENT_LOOP_STALL_RESTART_MS) {
      return;
    }

    const child = this.child;
    if (!child || child.killed || child.exitCode !== null) {
      return;
    }

    process.stderr.write(
      `[AcpBridge] ACP agent event loop stalled for ${Math.round(maxMs)}ms; killing child process to trigger restart\n`,
    );
    child.kill('SIGKILL');
  }

  /**
   * Bind the channel_loop SDK MCP server to ONE session through the child's
   * session-scoped runtime-add. The child then drives that server through the
   * session's own `sendSdkMcpMessage`, so its reverse frames carry the session
   * id, and the binding here is what makes that id trustworthy.
   *
   * 日本語
   * channel_loop SDK MCP サーバーを、子のセッション単位 runtime-add を通じて「1 つの」セッションにバインドする。
   * 子はその後、そのセッション自身の `sendSdkMcpMessage` でサーバーを駆動するので、逆方向フレームには
   * セッション ID が載る。そしてここでのバインドこそが、その ID を信頼できるものにする。
   * 【補足】重複排除の仕組み: 進行中のバインドがあればその Promise を返し、バインド済みなら true を即返す。
   * 新規なら bindChannelLoopMcpServer() の Promise を channelLoopMcpBindings に登録し、完了時（finally）に
   * 自分自身がまだ登録されている場合だけ取り除く。戻り値は「バインドできたか」。
   */
  private async registerChannelLoopMcpServer(
    sessionId: string,
  ): Promise<boolean> {
    if (!this.connection || !this.channelLoopMcpServer) return false;
    const inFlight = this.channelLoopMcpBindings.get(sessionId);
    if (inFlight) return inFlight;
    if (this.channelLoopMcpBoundSessions.has(sessionId)) return true;
    const binding = this.bindChannelLoopMcpServer(sessionId).finally(() => {
      if (this.channelLoopMcpBindings.get(sessionId) === binding) {
        this.channelLoopMcpBindings.delete(sessionId);
      }
    });
    this.channelLoopMcpBindings.set(sessionId, binding);
    return binding;
  }

  private async bindChannelLoopMcpServer(sessionId: string): Promise<boolean> {
    // Claim the binding before the runtime-add can answer: the child discovers
    // the newly added server inside that call, so its `tools/list` frame can
    // arrive before the add resolves, and it must already resolve here.
    // runtime-add が応答する前にバインドを占有（claim）しておく: 子はその呼び出しの中で新しく追加された
    // サーバーを発見するので、`tools/list` フレームが add の完了より先に届くことがあり、その時点でここで解決できなければならない。
    this.channelLoopMcpBoundSessions.add(sessionId);
    // The claim is ownership-checked: a discard can drop it and a reload can
    // bind the same session again while this attempt is still in flight, so a
    // late failure must not erase the newer attempt's claim.
    // 占有は所有権チェック付き: この試行が進行中の間に、discard が占有を外し、reload が同じセッションを
    // 再バインドすることがありうるので、遅れて届いた失敗が新しい試行の占有を消してはならない。
    const claim: object = {};
    this.channelLoopMcpBindClaims.set(sessionId, claim);
    // 【補足】子へ runtime-add を送る。config.type 'sdk' + CLIENT_MCP_OVER_WS_CONFIG_FLAG は
    // 「MCP サーバーの実体はクライアント（このブリッジ）側にあり、メッセージは client_mcp/message で中継する」という指定。
    // 子が予算超過などで登録をスキップした場合（{ skipped: true, reason }）や失敗・タイムアウト時は占有を解放して false を返す。
    try {
      const result = await withTimeout(
        this.connection!.extMethod(SESSION_MCP_RUNTIME_ADD_METHOD, {
          sessionId,
          name: CHANNEL_LOOP_MCP_SERVER_NAME,
          originatorClientId: 'channel',
          config: {
            type: 'sdk',
            [CLIENT_MCP_OVER_WS_CONFIG_FLAG]: true,
          },
        }),
        CHANNEL_TOOL_BIND_TIMEOUT_MS,
        `channel loop MCP bind timed out after ${CHANNEL_TOOL_BIND_TIMEOUT_MS}ms`,
      );
      if (isSkippedMcpRegistration(result)) {
        this.releaseChannelLoopMcpBindClaim(sessionId, claim);
        process.stderr.write(
          `[AcpBridge] Channel loop MCP server binding for session ${sanitizeLogText(sessionId, 128)} skipped${formatSkippedRegistrationReason(result)}\n`,
        );
        return false;
      }
      return true;
    } catch (error) {
      this.releaseChannelLoopMcpBindClaim(sessionId, claim);
      process.stderr.write(
        `[AcpBridge] Failed to bind channel loop MCP server to session ${sanitizeLogText(sessionId, 128)}: ${sanitizeLogText(error instanceof Error ? error.message : String(error), 512)}\n`,
      );
      return false;
    }
  }

  /**
   * Release a failed bind's optimistic claim, but only while this attempt
   * still owns it: a newer bind for the same session may have claimed it.
   *
   * 日本語
   * 失敗したバインドが楽観的に取った占有を解放する。ただし、この試行がまだ所有している場合に限る:
   * 同じセッションに対するより新しいバインドが占有を取っているかもしれないため。
   */
  private releaseChannelLoopMcpBindClaim(
    sessionId: string,
    claim: object,
  ): void {
    if (this.channelLoopMcpBindClaims.get(sessionId) !== claim) return;
    this.channelLoopMcpBindClaims.delete(sessionId);
    this.channelLoopMcpBoundSessions.delete(sessionId);
  }

  // 【補足】discardSession() から呼ばれ、子側のセッションから channel_loop MCP サーバーを外す。失敗はログのみで例外にしない。
  private async removeChannelLoopMcpServer(
    conn: ClientSideConnection,
    sessionId: string,
  ): Promise<void> {
    try {
      await withTimeout(
        conn.extMethod(SESSION_MCP_RUNTIME_REMOVE_METHOD, {
          sessionId,
          name: CHANNEL_LOOP_MCP_SERVER_NAME,
          originatorClientId: 'channel',
        }),
        CHANNEL_TOOL_BIND_TIMEOUT_MS,
        `channel loop MCP unbind timed out after ${CHANNEL_TOOL_BIND_TIMEOUT_MS}ms`,
      );
    } catch (error) {
      process.stderr.write(
        `[AcpBridge] Failed to remove channel loop MCP server from session ${sanitizeLogText(sessionId, 128)}: ${sanitizeLogText(error instanceof Error ? error.message : String(error), 512)}\n`,
      );
    }
  }

  // 【補足】子から呼ばれる拡張メソッドのディスパッチャー。
  // - client_mcp/message: channel_loop MCP サーバー宛ての JSON-RPC フレーム → handleClientMcpMessage()
  // - craft/drainMidTurnQueue: ターン途中メッセージを最大 MID_TURN_DRAIN_BATCH 件返し、残りはキューに残す
  // - craft/claimTodoStopGuardContinuation: 既知セッションなら claimed=true
  // それ以外は JSON-RPC の methodNotFound エラーを投げる。
  private async handleExtMethod(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (method === CLIENT_MCP_MESSAGE_METHOD) {
      return this.handleClientMcpMessage(params);
    }
    if (method === MID_TURN_QUEUE_DRAIN_METHOD) {
      const sessionId =
        typeof params['sessionId'] === 'string' ? params['sessionId'] : '';
      const queued =
        sessionId && this.knownSessionIds.has(sessionId)
          ? this.midTurnMessageQueues.get(sessionId)
          : undefined;
      // One response may carry at most what the ACP child consumes
      // (MAX_MID_TURN_DRAIN_ITEMS in the child); it DROPS the overflow rather
      // than deferring it, so anything past the batch stays queued for the
      // child's next drain request.
      // 1 応答に載せられるのは、ACP 子プロセスが消費する件数（子側の MAX_MID_TURN_DRAIN_ITEMS）まで。
      // 子は超過分を後回しにせず「捨てる」ので、バッチを超えた分は子の次の drain 要求までキューに残しておく。
      // 【補足】hasQueuedPrompt: false … このブリッジは「次のターン用にキュー済みのプロンプト」を子に知らせる仕組みを持たない。
      const batch = queued?.slice(0, MID_TURN_DRAIN_BATCH) ?? [];
      if (queued) {
        const rest = queued.slice(MID_TURN_DRAIN_BATCH);
        if (rest.length > 0) {
          this.midTurnMessageQueues.set(sessionId, rest);
        } else {
          this.midTurnMessageQueues.delete(sessionId);
        }
      }
      return { messages: batch, hasQueuedPrompt: false };
    }
    if (method === TODO_STOP_GUARD_CONTINUATION_CLAIM_METHOD) {
      const sessionId =
        typeof params['sessionId'] === 'string' ? params['sessionId'] : '';
      return {
        claimed: this.knownSessionIds.has(sessionId),
        hasQueuedPrompt: false,
      };
    }
    throw RequestError.methodNotFound(method);
  }

  // 【補足】子から中継されてきた channel_loop MCP サーバー宛ての JSON-RPC メッセージを処理する。
  //   1. サーバー未生成・サーバー名不一致・payload 不正ならエラー
  //   2. フレームの sessionId をバインド台帳で検証（boundSessionId）。台帳に無い ID は carriedSessionId として
  //      別枠で渡す（ChannelLoopMcpServer 側で「ID 無し」と「バインド無し」のエラー文言を区別するためだけに使い、権限は与えない）
  //   3. ChannelLoopMcpServer.handleMessage() で処理し、診断ログ（任意）を出す
  //   4. 通知（応答不要）だった場合は空の result を返す（ACP の拡張メソッドは何らかの応答を返す必要があるため）
  private async handleClientMcpMessage(
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (!this.channelLoopMcpServer) {
      throw new Error('Channel loop MCP server is not registered.');
    }
    const server = params['server'];
    if (server !== CHANNEL_LOOP_MCP_SERVER_NAME) {
      throw new Error(`Unknown client MCP server: ${String(server)}`);
    }
    const payload = params['payload'];
    if (typeof payload !== 'object' || payload === null) {
      throw new Error('Invalid client MCP payload.');
    }
    const sessionId = this.boundSessionId(params);
    const rawSessionId = params['sessionId'];
    const carriedSessionId =
      sessionId === undefined &&
      typeof rawSessionId === 'string' &&
      rawSessionId.length > 0
        ? rawSessionId
        : undefined;
    const response = await this.channelLoopMcpServer.handleMessage(
      payload as JsonRpcMessage,
      { sessionId, carriedSessionId },
    );
    this.logChannelToolDiagnostic(params, sessionId, response);
    if (!response) {
      return { payload: { jsonrpc: '2.0', id: 0, result: {} } };
    }
    return { payload: response };
  }

  /**
   * `QWEN_CHANNEL_TOOL_DIAG=1` trace of one `client_mcp/message` frame: which
   * method it is, which session id the frame carried, whether this bridge had
   * bound that session, and what the reply contained. Off by default because
   * the read runs per frame on a hot path.
   *
   * 日本語
   * `QWEN_CHANNEL_TOOL_DIAG=1` のときの、`client_mcp/message` フレーム 1 つ分のトレース: どのメソッドか、
   * フレームがどのセッション ID を運んでいたか、このブリッジがそのセッションをバインドしていたか、返信に何が入っていたか。
   * 読み取りがホットパス上でフレームごとに走るため、既定では無効。
   * 【補足】出力対象は tools/list と tools/call のみ。チャット本文ではなくツール名・件数・エラー概要だけを記録する。
   */
  private logChannelToolDiagnostic(
    params: Record<string, unknown>,
    sessionId: string | undefined,
    response: JsonRpcMessage | undefined,
  ): void {
    if (process.env[CHANNEL_TOOL_DIAG_ENV] !== '1') return;
    const payload = params['payload'];
    const message =
      typeof payload === 'object' && payload !== null
        ? (payload as Record<string, unknown>)
        : undefined;
    const method =
      typeof message?.['method'] === 'string'
        ? (message['method'] as string)
        : '<none>';
    if (method !== 'tools/list' && method !== 'tools/call') return;
    const rawSessionId = params['sessionId'];
    const carried =
      typeof rawSessionId === 'string' && rawSessionId.length > 0
        ? rawSessionId
        : undefined;
    // A known-but-unbound session is exactly the state this switch exists to
    // explain, so resolve the owner from the id the frame carried too. An id
    // in neither ledger acquires nothing (fail closed).
    // 既知だが未バインドのセッションこそ、このスイッチが説明するために存在する状態なので、フレームが運んできた ID からも
    // 所有チャネルを解決する。どちらの台帳にも無い ID は何も得られない（安全側に倒す = fail closed）。
    // 【補足】ここでの解決は診断ログ表示のためだけで、ツール実行の権限判定には使われない。
    const ownerId =
      sessionId ??
      (carried !== undefined && this.knownSessionIds.has(carried)
        ? carried
        : undefined);
    const owner =
      ownerId === undefined ? undefined : this.sessionOwners.get(ownerId);
    const result = response?.['result'];
    const resultRecord =
      typeof result === 'object' && result !== null
        ? (result as Record<string, unknown>)
        : undefined;
    const listed = resultRecord?.['tools'];
    const rpcError = response?.['error'];
    let detail: string;
    if (method === 'tools/list') {
      detail = `tools=${Array.isArray(listed) ? listed.length : '?'}`;
    } else {
      // The tool name is what separates a loop-handler failure from a platform
      // failure; the JSON-RPC error arm never carries a result, so read it
      // alongside the result arm or a failed call looks like a success.
      // ツール名は、ループハンドラーの失敗とプラットフォーム側の失敗を見分ける手掛かりになる。JSON-RPC の
      // error 側の応答には result が無いので、result 側と並べて error も読まないと、失敗した呼び出しが成功に見えてしまう。
      const toolName = readToolCallName(message);
      detail =
        `tool=${toolName === undefined ? '<none>' : sanitizeLogText(toolName, 64)}` +
        ` isError=${resultRecord?.['isError'] === true || rpcError !== undefined}` +
        ` rpcError=${rpcError === undefined ? 'none' : sanitizeLogText(describeRpcError(rpcError), 256)}`;
    }
    process.stderr.write(
      `[AcpBridge] channel-tool-diag method=${method} sessionId=${
        carried === undefined ? '<absent>' : sanitizeLogText(carried, 128)
      } bound=${sessionId !== undefined} known=${
        carried !== undefined && this.knownSessionIds.has(carried)
      } owner=${owner === undefined ? '<none>' : sanitizeLogText(owner, 64)} ${detail}\n`,
    );
  }

  // 【補足】ループツール呼び出しを処理するハンドラーを選ぶ。
  // ハンドラーが 1 つだけで canHandle を持たなければそれを無条件に使う（単一チャネルの単純な構成）。
  // それ以外は canHandle(sessionId) が true を返す最初のハンドラーを使い、無ければエラー（MCP 側でツールエラーとして返る）。
  private resolveChannelLoopToolHandler(
    sessionId: string,
  ): ChannelLoopToolHandler {
    if (
      this.channelLoopToolHandlers.length === 1 &&
      !this.channelLoopToolHandlers[0]!.canHandle
    ) {
      return this.channelLoopToolHandlers[0]!;
    }
    const handler = this.channelLoopToolHandlers.find(
      (candidate) => candidate.canHandle?.(sessionId) === true,
    );
    if (handler) return handler;
    throw new Error(
      this.channelLoopToolHandlers.length === 0
        ? 'No channel loop tool handler is registered.'
        : `No channel loop handler matched session ${sessionId}.`,
    );
  }
}

// 【補足】Promise にタイムアウトを付けるヘルパー。Promise.race で「本処理」と「指定時間後に reject する Promise」を競わせる。
// 元の処理自体はキャンセルされない（結果が無視されるだけ）点に注意。finally でタイマーを必ず解除し、
// unref() でタイマーがプロセスの終了を引き止めないようにする。<T> はジェネリクスで、本処理の結果型をそのまま返す。
async function withTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  message: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([operation, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// 【補足】AbortSignal（中断シグナル）で Promise の待機を打ち切れるようにするヘルパー（btw() で使用）。
// signal が abort されると AbortError で reject する。withTimeout と同様、元の処理そのものは止まらない。
// finally でリスナーを外し、長寿命の signal にリスナーが溜まらないようにしている。
async function withAbortSignal<T>(
  operation: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return operation;
  if (signal.aborted) throw createAbortError();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(createAbortError());
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([operation, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

function createAbortError(): Error {
  const error = new Error('BTW request aborted');
  error.name = 'AbortError';
  return error;
}

/** Tool name a `tools/call` payload names, for the diagnostic trace. （診断トレース用に、`tools/call` ペイロードが指定しているツール名を取り出す） */
function readToolCallName(
  message: Record<string, unknown> | undefined,
): string | undefined {
  const callParams = message?.['params'];
  if (typeof callParams !== 'object' || callParams === null) return undefined;
  const name = (callParams as Record<string, unknown>)['name'];
  return typeof name === 'string' && name.length > 0 ? name : undefined;
}

/** Stringify a JSON-RPC error reply for the diagnostic trace. （診断トレース用に、JSON-RPC のエラー応答を文字列化する。循環参照などで失敗したら String() に縮退） */
function describeRpcError(error: unknown): string {
  try {
    return JSON.stringify(error) ?? String(error);
  } catch {
    return String(error);
  }
}

// 【補足】runtime-add の結果が「スキップされた」（{ skipped: true }）かを判定する。
// formatSkippedRegistrationReason はその理由をログ用に整形する（理由が無ければ '.' だけ）。
function isSkippedMcpRegistration(result: unknown): boolean {
  return (
    typeof result === 'object' &&
    result !== null &&
    (result as { skipped?: unknown }).skipped === true
  );
}

function formatSkippedRegistrationReason(result: unknown): string {
  if (typeof result !== 'object' || result === null) return '.';
  const reason = (result as { reason?: unknown }).reason;
  return typeof reason === 'string' && reason.length > 0
    ? `: ${sanitizeLogText(reason, 256)}`
    : '.';
}
