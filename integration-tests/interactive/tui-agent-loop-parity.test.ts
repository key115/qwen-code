/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The TUI that `QWEN_E2E_RENDERER` selects, Ink or OpenTUI, runs each
 * scripted scenario twice, with `QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP` forced
 * to `0` and to `1` per arm, and the two runs must send the model the same
 * requests and record the same session. Each scenario runs a third time with
 * `QWEN_CODE_ENABLE_EVENT_BUS_AGENT_LOOP` set as well, which must match the
 * run on the shared loop. Every arm pins the switches explicitly because the
 * nightly legs export them and InteractiveSession forwards them into the
 * isolated child env. Scenarios with an expected screen message check for it
 * in each run. Full screens repaint on timers and are not compared.
 *
 * 日本語
 * `QWEN_E2E_RENDERER` で選ばれた TUI（Ink または OpenTUI）で、台本どおりの各シナリオを
 * `QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP` を `0` と `1` に固定した 2 回ずつ実行し、
 * 両者がモデルへ同じリクエストを送り、同じセッション記録を残すことを確認する。
 * さらに `QWEN_CODE_ENABLE_EVENT_BUS_AGENT_LOOP` も有効にした 3 回目を実行し、
 * 共有ループ（shared loop）の実行結果と一致しなければならない。
 * nightly のジョブはこれらのスイッチを環境変数として export しており、InteractiveSession が
 * 隔離された子プロセスの env にも転送するため、各実行（arm）でスイッチを明示的に固定している。
 * 画面に出るべきメッセージがあるシナリオは各実行でそれを確認する。
 * 画面全体はタイマーで再描画されるため比較しない。
 */

// 【補足】このファイルの役割: 「エージェントループ（モデル呼び出し → ツール実行 → 結果を返して再呼び出し、
// の繰り返し）」の新旧実装が、TUI から見て完全に同じ振る舞いをすることを E2E で保証するパリティ
// （parity = 同等性）テスト。
// - current: 従来のループ（UNIFIED=0）
// - shared : 共有エージェントループ（UNIFIED=1）。packages/cli/src/ui/hooks/shared-loop-round.ts 等が使われる
// - kernel : 共有ループ + イベントバス・カーネル（EVENT_BUS=1）
// 偽の OpenAI 互換サーバー（../fake-openai-server.ts）がモデルの応答を台本どおり返し、受け取った
// リクエストを記録する。3 回の実行で「送ったリクエスト」「チャット記録（.jsonl）」を正規化（normalize）して
// 比較し、差があれば新実装のリグレッションとみなす。
// また CLI のデバッグログに出る "model round on the shared agent loop" などの行を数え、
// 本当に新しいループ経路を通ったか（設定が効いていたか）も確認する。

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { E2E_MEMORY_SETTINGS_DEFAULTS } from '../e2e-memory-defaults.js';
import {
  fakeToolCall,
  startFakeOpenAIServer,
  type FakeOpenAIResponse,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';
import { pickE2eRenderer } from '../renderer-matrix.js';
import { IS_CONTAINER_SANDBOX, readDebugLogs } from '../test-helper.js';
import { InteractiveSession } from './interactive-session.js';

// 【補足】JSON をパースした任意のオブジェクト。Java でいう Map<String, Object> に相当する。
type JsonObject = Record<string, unknown>;

// 【補足】1 つのテストシナリオの台本。「何を入力し、モデル（偽サーバー）がどう答え、
// 結果として何回リクエストが飛ぶべきか」をまとめて宣言する。`?` 付きのプロパティは省略可能
// （Java の Optional に近いが、未指定時は undefined になる）。
interface Scenario {
  name: string;
  // 【補足】TUI に順番に入力するプロンプト。
  prompts: string[];
  /** Files to create in the workspace, by relative path. （ワークスペースに作成するファイル。キーは相対パス） */
  files?: Record<string, string>;
  // 【補足】ホームの settings.json にマージする追加設定（フック設定など）。
  settings?: JsonObject;
  /** The approval mode; YOLO by default. （承認モード。省略時は YOLO＝ツールを確認なしで実行） */
  approvalMode?: 'default';
  /** Answers each tool approval the prompt asks for, in order. （プロンプトが求めるツール承認ダイアログに、順番どおりに答える） */
  approvals?: Array<{
    answer: 'allow' | 'deny';
    /**
     * Evidence the answer took effect, in place of watching the dialog
     * close: a renderer that paints the close and the next approval's
     * entrance in one frame never shows the gap between them.
     *
     * 日本語
     * 回答が反映されたことを示す証拠。ダイアログが閉じるのを画面で待つ代わりに使う。
     * レンダラーによっては「閉じる」描画と「次の承認ダイアログの表示」を 1 フレームで描くため、
     * その間の「何も出ていない瞬間」を画面から観測できないことがある。
     * 【補足】例えば「ファイルが実際に書き込まれたか」をワークスペースで確認する関数を渡す。
     */
    settled?: (workspace: string) => boolean;
  }>;
  /** Presses Esc once this text is on screen. （このテキストが画面に出たら Esc を押す＝実行中ツールのキャンセル） */
  cancelOn?: string;
  /** Disconnects the first response once this text is visible. （このテキストが見えたら最初の応答の接続を切断する） */
  disconnectOn?: string;
  /** Submits `input` once `on` is on screen, while the turn runs. （ターン実行中、`on` が画面に出たら `input` を送信する＝入力のキューイング） */
  queue?: { on: string; input: string };
  /** Presses Ctrl+Y this many times after the prompt, each after a turn. （プロンプト後、ターンが終わるたびに Ctrl+Y（再試行）をこの回数押す） */
  retries?: number;
  /**
   * Wait for turns started by the session after the prompts, such as Goal
   * continuations, background notifications, cron fires and teammate reports.
   * These scenarios run only on Ink and wait until all `requests` are sent.
   *
   * 日本語
   * プロンプトの後にセッション自身が始めるターン（Goal の継続、バックグラウンド処理の通知、
   * cron の発火、チームメイトからの報告など）を待つ。
   * このシナリオは Ink でのみ実行し、`requests` 件すべてが送られるまで待つ。
   */
  laterTurns?: boolean;
  /** Environment for the TUI, over the suite's. （TUI に渡す環境変数。スイート共通の値を上書きする） */
  env?: Record<string, string>;
  /**
   * The reply to a request that does not stream, such as a Goal check;
   * `undefined` leaves it to the suite's.
   *
   * 日本語
   * ストリーミングしないリクエスト（Goal の達成判定など）への応答。
   * `undefined` を返すとスイート既定の応答（メモリ選択の空 JSON）に任せる。
   */
  sideReply?: (body: JsonObject) => FakeOpenAIResponse | undefined;
  /** The requests that do not stream each run must send, when checked. （各実行が送るべき非ストリーミングリクエスト数。指定時のみ検査） */
  sideRequests?: number;
  /** What else differs per run in this scenario. （このシナリオで実行ごとに変わる値＝比較から除外するもの） */
  volatile?: Volatile;
  /**
   * For requests from more than one agent, whose order across agents varies
   * from run to run: which agent sent a request. Each agent's requests are
   * compared in the order it sent them.
   *
   * 日本語
   * 複数エージェント（リーダーとサブエージェントなど）がリクエストを送る場合、エージェント間の
   * 順序は実行ごとに入れ替わり得る。そこで各リクエストの送り主を判定する関数を渡し、
   * エージェントごとに送信順で比較する。
   */
  agent?: (messages: JsonObject[]) => string;
  /** The model requests each run must send, retries included. （各実行が送るべきモデルリクエスト数。再試行分も含む） */
  requests: number;
  /**
   * The model rounds the TUI sends; a retry or a Stop-hook continuation runs
   * inside its round.
   *
   * 日本語
   * TUI が送るモデルラウンド（round）数。再試行や Stop フックによる継続は同じラウンド内で行われるので、
   * requests より少なくなることがある。
   */
  rounds: number;
  /** The tool batches the TUI runs, one per round that calls tools. （TUI が実行するツールバッチ数。ツールを呼ぶラウンドごとに 1 つ） */
  batches: number;
  /** The tool batches its subagents run. （サブエージェントが実行するツールバッチ数） */
  subagentBatches?: number;
  /**
   * Text both runs must show at the end, for a scenario that sends and
   * records nothing.
   *
   * 日本語
   * 何も送らず何も記録しないシナリオ用に、両方の実行が最後に画面へ表示すべきテキスト。
   */
  shows?: string;
  /** Text both runs' session records must contain. （両方の実行のセッション記録に含まれるべきテキスト） */
  recorded?: string;
  /** Text both runs' model requests must contain. （両方の実行のモデルリクエストに含まれるべきテキスト） */
  sent?: string;
  /**
   * An intended difference on OpenTUI, listed in the design doc: text only
   * the run with the setting on sends, in place of comparing the runs.
   *
   * 日本語
   * OpenTUI での意図的な差分（設計ドキュメントに記載）。設定を有効にした実行だけが送るテキストで、
   * これを指定したシナリオは OpenTUI では実行同士の比較の代わりにこの有無を確認する。
   */
  openTuiSends?: string;
  /**
   * The model's reply to a streaming request, from its message history;
   * `index` counts this run's streaming requests, retries included.
   *
   * 日本語
   * ストリーミングリクエストに対するモデルの応答を、メッセージ履歴から決める関数。
   * `index` はこの実行で何番目のストリーミングリクエストか（再試行も含めて数える）。
   * 【補足】戻り値は Promise でもよい。チームメイトのシナリオでは、リーダー側の記録を待ってから
   * 応答することで、実行ごとに応答順がぶれないようにしている。
   */
  reply: (
    messages: JsonObject[],
    dir: string,
    index: number,
  ) => FakeOpenAIResponse | Promise<FakeOpenAIResponse>;
}

// 【補足】実行ごとに値が変わる（比較すると必ず差が出てしまう）部分の指定。normalize() で使う。
interface Volatile {
  /** Fields to leave out. （比較から取り除くフィールド名） */
  keys?: string[];
  /** Text to replace, applied to the JSON text. （置換するテキスト。JSON 文字列に対して [正規表現, 置換後] を適用する） */
  text?: Array<[RegExp, string]>;
}

// 【補足】1 回の実行（arm）で集めた結果。run() が返し、テスト本体で 3 回分を比較する。
interface Run {
  // 【補足】正規化済みのストリーミングリクエスト（モデルラウンド）の本文。
  requests: unknown[];
  /** The requests that do not stream, such as a Goal check. （ストリーミングしないリクエスト。Goal の判定など） */
  sideRequests: unknown[];
  // 【補足】正規化済みのセッション記録（chats/*.jsonl の各行）。
  records: unknown[];
  /** The screen after the last prompt. （最後のプロンプト後の画面） */
  screen: string;
  /** How many model rounds the debug log says ran on the shared loop. （デバッグログ上、共有ループで実行されたモデルラウンド数） */
  sharedRounds: number;
  /** How many tool batches the debug log says ran on the shared loop. （デバッグログ上、共有ループで実行されたツールバッチ数） */
  sharedBatches: number;
  /** How many subagent tool batches the debug log says ran on it. （同じく共有ループ上のサブエージェントのツールバッチ数） */
  sharedSubagentBatches: number;
  /** How many model rounds the debug log says ran on the event-bus kernel. （デバッグログ上、イベントバス・カーネルで実行されたモデルラウンド数） */
  kernelRounds: number;
}

/**
 * The root config's `retry: 2` would rerun both TUI sessions after a stall,
 * tripling its cost in the required gate. A starved shared host stretches
 * every mocked turn several-fold — the teammate case measured ~395s under
 * contention (#18119) — so the ceiling leaves room for three arms of the
 * later-turns chain below.
 *
 * 日本語
 * ルートの設定にある `retry: 2` のままだと、停滞（stall）したときに TUI セッション 2 つ分を丸ごと
 * やり直すことになり、必須ゲート（CI の required チェック）でのコストが 3 倍になる。
 * 負荷の高い共有ホストではモックしたターンも数倍遅くなる（チームメイトのケースは競合下で
 * 約 395 秒かかった実測がある、#18119）ので、タイムアウト上限は後述の「後続ターン」の連鎖を
 * 3 つの実行（arm）分こなせる余裕を持たせている。
 * 【補足】vitest の it() に渡すオプション。retry=0 で自動再実行を禁止し、1 ケース 10 分まで許す。
 */
const PARITY_CASE_OPTIONS = { retry: 0, timeout: 600_000 };

/**
 * The helper gate's ceiling: hardening for a slow-but-live leader, not a fix
 * for #18027. Past it the fake server answers 500 and the CLI's retry adds a
 * request the strict parity count rejects — but a resend inflates that count
 * with no expiry at all, since the server counts a request before it awaits
 * the handler and writes any header. The enclosing waits (TURN_BUDGET) must
 * stay strictly above this ceiling so a leader slow to record its waiting
 * answer reaches the gate, not the harness, first; a leader stalled before
 * that answer is sent never enters the gate.
 *
 * 日本語
 * ヘルパー用ゲート（後述のチームメイトシナリオで、ヘルパーの応答をリーダーの記録が出るまで止める仕組み）
 * の上限時間。これは「遅いが生きている」リーダーへの耐性強化であり、#18027 の根本修正ではない。
 * 上限を超えると偽サーバーは 500 を返し、CLI の再試行でリクエストが 1 件増えるため、
 * 厳密なリクエスト数の比較で失敗する。ただし再送（resend）は期限なしでその件数を増やしてしまう。
 * サーバーはハンドラーを await してヘッダーを書く前にリクエストを数えるからである。
 * 外側の待機（TURN_BUDGET）はこの上限より厳密に長くしておく必要がある。そうすれば、
 * 待機中の返答を記録するのが遅いリーダーは、テストハーネスより先にゲートの上限に達する。
 * なお、その返答を送る前に止まったリーダーはそもそもゲートに入らない。
 */
const HELPER_GATE_BUDGET = 90_000;

/** Above the gate, under the SDK's 120 s request timeout (DEFAULT_TIMEOUT). （ゲートより長く、SDK のリクエストタイムアウト 120 秒（DEFAULT_TIMEOUT）より短い） */
// 【補足】1 ターン分のリクエスト完了を待つ上限（後述の turnEnds() で使う）。
const TURN_BUDGET = HELPER_GATE_BUDGET + 15_000;

/**
 * A session's own later turns — a teammate report reaching the leader, a
 * notification, a cron fire — start after the prompt's turn settled, so this
 * wait carries their whole chain on a starved host (#18119). It runs once per
 * arm; the case ceiling above covers three of them.
 *
 * 日本語
 * セッション自身が始める後続ターン（リーダーへのチームメイト報告、通知、cron の発火など）は
 * プロンプトのターンが落ち着いた後に始まるので、この待機は負荷の高いホスト上でもその連鎖全体を
 * カバーする（#18119）。実行（arm）ごとに 1 回走り、上のケース上限は 3 回分をカバーしている。
 */
const LATER_TURN_BUDGET = 150_000;

/** What the TUI logs for each model round it sends on the shared loop. （共有ループでモデルラウンドを送るたびに TUI がデバッグログへ出す文字列） */
// 【補足】この文字列の出現回数を数えて Run.sharedRounds とする。CLI 側の出力元は
// packages/cli/src/ui/hooks/shared-loop-round.ts など。文言を変えるとこのテストが壊れる。
const SHARED_ROUND_LOG = 'model round on the shared agent loop';
/**
 * Match the adapter's execution marker against the prompt IDs of the TUI's
 * own rounds; a subagent logs its rounds without "model round".
 *
 * 日本語
 * アダプターの実行マーカー（`[EVENT_BUS] ... runAgentLoopOnBus started`）を、TUI 自身のラウンドの
 * プロンプト ID と突き合わせる。サブエージェントは "model round" を付けずにラウンドをログするので、
 * こうすることで TUI 本体のラウンドだけを数えられる。
 * 【補足】手順:
 *   1. "model round on the shared agent loop (prompt <ID>)" から TUI 本体のプロンプト ID を集める。
 *   2. "runAgentLoopOnBus started ... (prompt <ID>)" のうち、ID が 1. に含まれるものだけを数える。
 */
function countKernelRounds(debugLog: string): number {
  const promptIds = new Set(
    Array.from(
      debugLog.matchAll(
        /model round on the shared agent loop \(prompt ([^)]+)\)/g,
      ),
      ([, promptId]) => promptId,
    ),
  );
  return Array.from(
    debugLog.matchAll(
      /\[EVENT_BUS\][^\n]* runAgentLoopOnBus started \S+ \(prompt ([^)]+)\)/g,
    ),
  ).filter(([, promptId]) => promptIds.has(promptId)).length;
}
/** The first option of a tool approval. （ツール承認ダイアログの最初の選択肢。ダイアログ表示の判定に使う） */
const APPROVAL_PROMPT = 'Yes, allow once';

/** What the TUI logs for each tool batch it runs on the shared loop. （共有ループでツールバッチを実行するたびに TUI が出すログ文字列） */
const SHARED_BATCH_LOG = 'tool batch on the shared agent loop';
/** What a subagent logs for each tool batch it runs on the shared loop. （サブエージェントが共有ループでツールバッチを実行するたびに出すログ） */
const SHARED_SUBAGENT_BATCH_LOG =
  /subagent \S+ round \d+ tool batch on the shared loop/g;

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

// 【補足】check() が true を返すまで 100ms 間隔でポーリングする汎用の待機関数。
// timeout を過ぎたら reason（と context() があれば現在の画面など）を含むエラーを投げる。
// 画面描画やファイル書き込みは非同期に起きるため、固定 sleep ではなくこの「条件待ち」を使う。
async function until(
  check: () => boolean | Promise<boolean>,
  reason: string,
  timeout = 30_000,
  context?: () => Promise<string>,
) {
  const deadline = Date.now() + timeout;
  while (!(await check())) {
    if (Date.now() > deadline)
      throw new Error(context ? `${reason}\n${await context()}` : reason);
    await sleep(100);
  }
}

// 【補足】ディレクトリ配下の全ファイルのパスを再帰的に列挙する（セッション記録 .jsonl を探すのに使う）。
function files(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = join(directory, entry.name);
    return entry.isDirectory() ? files(file) : [file];
  });
}

// 【補足】UUID 形式のランダム ID。実行ごとに変わるので normalize() で <ID> に置き換える。
const RANDOM_ID =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

// The startup context's date, in `formatDateForContext`'s format. Runs that
// straddle midnight render it a day apart.
// 起動時コンテキストに含まれる日付（`formatDateForContext` の書式）。
// 日付をまたいで実行されると 2 つの実行で 1 日ずれるため、<DATE> に置き換えて比較する。
const CONTEXT_DATE =
  /\b(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (?:January|February|March|April|May|June|July|August|September|October|November|December) \d{1,2}, \d{4}\b/g;

// Fields that differ between two runs of the same scenario.
// 同じシナリオでも 2 回の実行で必ず値が変わるフィールド（ID、時刻、所要時間、作業ディレクトリなど）。
// 【補足】normalize() はこれらのキーを JSON から取り除いてから比較する。
const VOLATILE_KEYS = new Set([
  'uuid',
  'parentUuid',
  'sessionId',
  'timestamp',
  'cwd',
  'version',
  'gitBranch',
  'durationMs',
  'duration_ms',
  'apiTimeMs',
  'startedAt',
  'endedAt',
  'event.timestamp',
  // When a write backed up the file it replaced.
  // 書き込み時に、置き換えた元ファイルをバックアップした時刻。
  'backupTime',
  // A shell command's process.
  // シェルコマンドのプロセス ID。
  'pid',
]);

// Timings, such as the telemetry recorded with each response.
// 各応答と一緒に記録されるテレメトリなどの所要時間。末尾が `_ms` / `Ms` のキーはすべて除外する。
const TIMING_KEY = /(_ms|Ms)$/;

// The sizes of a shell result's text. normalize() cannot recover them from
// the normalized text: the kernel picks the process id's width, which sets
// them, and the token estimates are ceilings of the same lengths, so they
// step with it too.
// シェル結果テキストのサイズ類。normalize() でテキストを正規化しても、これらの値は元に戻せない。
// OS カーネルが決めるプロセス ID の桁数でテキスト長が決まり、トークン推定値も同じ長さの切り上げ
// （ceil）なので、桁数に連動して変わってしまう。
// 【補足】例: pid が 99 と 100 では 1 文字違うので content_length も 1 違う。
// この配列はシェルを使うシナリオだけが Volatile.keys に指定する（全シナリオで消すと検出力が落ちるため）。
const SHELL_SIZE_VOLATILE_KEYS = [
  'content_length',
  'raw_content_length',
  'processed_estimated_tokens',
  'raw_estimated_tokens',
];

// The background shell scenario's launch text also names its task id, its
// process and the project's runtime directory.
// バックグラウンドシェルのシナリオでは、起動メッセージにタスク ID・プロセス ID・
// プロジェクトのランタイムディレクトリ（/tmp/<ハッシュ>/）も含まれるため、それらも置換する。
const BACKGROUND_SHELL_VOLATILE: Volatile = {
  keys: SHELL_SIZE_VOLATILE_KEYS,
  text: [
    [/\bbg_[0-9a-f]{8}\b/g, 'bg_<ID>'],
    [/(pid: |pid |<pid>)\d+/g, '$1<PID>'],
    [/\/tmp\/[0-9a-f]{64}\//g, '/tmp/<HASH>/'],
  ],
};

// The queued-input scenario runs a foreground shell, whose result names its
// process group and so carries the same size fields.
// 入力キューイングのシナリオはフォアグラウンドのシェルを実行し、その結果にはプロセスグループ ID が
// 含まれるので、同じサイズ系フィールドを除外する。
const FOREGROUND_SHELL_VOLATILE: Volatile = {
  keys: SHELL_SIZE_VOLATILE_KEYS,
};

// 【補足】日付のリマインダー（system-reminder）。日付をまたぐと内容や有無が変わり得るので、
// modelRequests() でリクエスト本文から取り除いてから比較する。
const DATE_REMINDER =
  /^<system-reminder>\n(?:Today's date is |The date has changed since earlier in this conversation\. )/;

// 【補足】履歴中のツール結果（role: 'tool'）の件数。偽モデルの reply() は
// 「何回ツールを返したか」でラウンドの進み具合を判断し、次に返す内容を決める。
const toolResults = (messages: JsonObject[]) =>
  messages.filter((message) => message['role'] === 'tool').length;

// 【補足】ユーザー発話の件数（system-reminder だけのメッセージは除く）。何番目の質問かの判定に使う。
const userTurns = (messages: JsonObject[]) =>
  messages.filter(
    (message) =>
      message['role'] === 'user' &&
      !JSON.stringify(message['content']).includes('<system-reminder>'),
  ).length;

const isDateReminder = (part: unknown) =>
  typeof (part as JsonObject)?.['text'] === 'string' &&
  DATE_REMINDER.test((part as JsonObject)['text'] as string);

/**
 * `dir` is the workspace; `scratch`, which holds it, is the run's home;
 * `volatile`, what else differs per run in the scenario.
 *
 * 日本語
 * `dir` はワークスペース、`scratch` はそれを含む実行ごとのホーム、`volatile` はこのシナリオで
 * 実行ごとに変わるその他の値。
 * 【補足】2 回の実行結果を `toEqual` で比較できるよう、実行ごとに変わる部分を消す関数。手順:
 *   1. 値を JSON 文字列にし、ワークスペース/スクラッチのパスを <DIR>/<SCRATCH> に、UUID を <ID> に、
 *      日付を <DATE> に、PGID を <PGID> に置換する。
 *   2. シナリオ固有の置換（volatile.text）を順に適用してから JSON.parse で戻す。
 *   3. オブジェクトを再帰的にたどり、VOLATILE_KEYS・volatile.keys・時間系キー（TIMING_KEY）を取り除く。
 */
function normalize(
  value: unknown,
  dir: string,
  scratch: string,
  volatile: Volatile = {},
): unknown {
  const replaced = JSON.parse(
    (volatile.text ?? []).reduce(
      (text, [pattern, replacement]) => text.replace(pattern, replacement),
      JSON.stringify(value ?? null)
        .split(dir)
        .join('<DIR>')
        .split(scratch)
        .join('<SCRATCH>')
        .replace(RANDOM_ID, '<ID>')
        .replace(CONTEXT_DATE, '<DATE>')
        // A shell command's result names its process group.
        // シェルコマンドの結果にはプロセスグループ ID が含まれる。
        .replace(/Process Group PGID: \d+/g, 'Process Group PGID: <PGID>'),
    ),
  );
  const keys = new Set(volatile.keys);
  const strip = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(strip);
    if (node && typeof node === 'object') {
      return Object.fromEntries(
        Object.entries(node as JsonObject)
          .filter(
            ([key]) =>
              !VOLATILE_KEYS.has(key) &&
              !keys.has(key) &&
              !TIMING_KEY.test(key),
          )
          .map(([key, child]) => [key, strip(child)]),
      );
    }
    return node;
  };
  return strip(replaced);
}

// 【補足】normalize() 自体の単体テスト。パリティ比較は normalize() に依存するので、
// 「消しすぎて本物の差分を見逃す」「消し足りず偶然の差で失敗する」の両方が起きないことを確認する。
// TUI を起動しないので、コンテナサンドボックスでも実行される。
describe('normalize', () => {
  // 【補足】起動時コンテキスト（日付入りの system-reminder）を含むリクエストを模したデータ。
  const startupContext = (today: string) => ({
    messages: [
      {
        role: 'user',
        content: [
          {
            text: `<system-reminder>\nThis is the Qwen Code. We are setting up the context for our chat.\nToday's date is ${today}.\n</system-reminder>`,
          },
        ],
      },
    ],
  });

  // 【補足】日付だけが違う 2 つのリクエストが同一とみなされること（日付をまたぐ実行への対策）を確認する。
  it('normalizes the date the startup context renders', () => {
    expect(
      normalize(
        startupContext('Wednesday, November 11, 2026'),
        '/workspace',
        '/scratch',
      ),
    ).toEqual(
      normalize(
        startupContext('Thursday, November 12, 2026'),
        '/workspace',
        '/scratch',
      ),
    );
  });

  // The background shell's launch text names its process, whose width the
  // kernel picks, so the telemetry record's byte and token counts of that text
  // differ between the two parity runs even after the pid text is normalized.
  // The recorded failure sat where both ceilings coincide; a pid one digit
  // wider diverges only when the shorter text's length is a multiple of four.
  //
  // 日本語
  // バックグラウンドシェルの起動メッセージにはプロセス ID が含まれ、その桁数は OS カーネルが決める。
  // そのため pid の文字列を正規化しても、テレメトリ記録に入るそのテキストのバイト数・トークン数は
  // 2 回のパリティ実行で異なってしまう。実際に記録された失敗は 2 つの切り上げ値が一致する位置で起きた。
  // pid が 1 桁長いとき差が出るのは、短い方のテキスト長が 4 の倍数のときだけである。
  // 【補足】トークン推定は ceil(長さ / 4) なので、長さが 4 の倍数 → +1 で初めて値が変わる。
  // つまり普段はたまたま一致して見逃され、まれに失敗する「フレーキー」の原因になっていた。
  // このテストは長さが 4 の倍数になる pid=99 と 100 を使い、その境界を確実に再現する。
  it('normalizes a byte count derived from a process id', () => {
    const launchText = (pid: number) =>
      'Background shell started.\n' +
      'id: bg_0123abcd\n' +
      `pid: ${pid}\n` +
      'output file: /tmp/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef/bg_0123abcd.output\n' +
      'status file: /tmp/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef/bg_0123abcd.status\n' +
      'To inspect: /tasks';
    const record = (pid: number, output = 'The job is done.') => {
      const text = launchText(pid);
      return {
        type: 'system',
        subtype: 'ui_telemetry',
        systemPayload: {
          uiEvent: {
            'event.name': 'tool_call',
            call_id: 'call_job',
            content_length: text.length,
            raw_content_length: text.length,
            raw_estimated_tokens: Math.ceil(text.length / 4),
            processed_estimated_tokens: Math.ceil((text.length + 64) / 4),
          },
        },
        message: {
          role: 'user',
          content: [
            {
              text:
                `<task-notification>\nBackground shell bg_0123abcd (pid ${pid}) completed.\n` +
                `${output}\n</task-notification>`,
            },
          ],
        },
      };
    };
    const launchRecord = (pid: number) => ({
      type: 'tool_result',
      message: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'call_job',
              name: 'run_shell_command',
              response: { output: launchText(pid) },
            },
          },
        ],
      },
    });
    const normalized = (pid: number, output?: string) =>
      normalize(
        [record(pid, output), launchRecord(pid)],
        '/workspace',
        '/scratch',
        BACKGROUND_SHELL_VOLATILE,
      );

    // Both ceilings step only when the shorter text is a multiple of four.
    // 2 つの切り上げ値がずれるのは、短い方のテキスト長が 4 の倍数のときだけ（前提条件の確認）。
    expect(launchText(99).length % 4).toBe(0);
    expect(normalized(99)).toEqual(normalized(100));
    // The notification and the answer the scenario asserts still compare.
    // シナリオが検査する通知とその内容は、正規化後も比較できる形で残っている。
    const [message] = normalized(99) as Array<{
      message: { content: Array<{ text: string }> };
    }>;
    expect(message.message.content[0].text).toContain(
      'Background shell bg_<ID> (pid <PID>) completed.\nThe job is done.',
    );
    // The runtime directory stays a directory in the launch text's paths.
    // 起動メッセージ中のパスで、ランタイムディレクトリは置換後もディレクトリの形を保つ。
    expect(JSON.stringify(normalized(99))).toContain(
      '/tmp/<HASH>/bg_<ID>.output',
    );
    // A real content difference still compares unequal.
    // 本物の内容の違い（ジョブ結果が違う）は、正規化しても不一致として検出される。
    expect(normalized(99)).not.toEqual(normalized(100, 'The job failed.'));
    // The counts stay comparable outside this scenario, where no launch text
    // derives them from a pid.
    // 起動メッセージから pid 由来の長さが生じないこのシナリオ以外では、件数フィールドは
    // 消されずに比較対象として残る（volatile を指定しなければ値はそのまま）。
    const plain = normalize(record(99), '/workspace', '/scratch') as {
      systemPayload: { uiEvent: JsonObject };
    };
    expect(plain.systemPayload.uiEvent['content_length']).toBe(
      launchText(99).length,
    );
    expect(plain.systemPayload.uiEvent['raw_content_length']).toBe(
      launchText(99).length,
    );
    expect(plain.systemPayload.uiEvent['raw_estimated_tokens']).toBe(
      Math.ceil(launchText(99).length / 4),
    );
    expect(plain.systemPayload.uiEvent['processed_estimated_tokens']).toBe(
      Math.ceil((launchText(99).length + 64) / 4),
    );

    // A foreground shell's result ends with its process group too, so the
    // queued-input scenario's sizes move with the pid's width in the same
    // way. These texts cross a multiple of four, which steps both ceilings.
    // フォアグラウンドシェルの結果も末尾にプロセスグループ ID を含むので、入力キューイングの
    // シナリオのサイズ値も同様に pid の桁数で動く。以下のテキストは 4 の倍数をまたぐので、
    // 2 つの切り上げ値が両方とも変わる（pid=999 と 1000 を使う）。
    const shellText = (pid: number, output = 'queue-now') =>
      `Command: echo ${output} && node -e "setTimeout(() => {}, 5000)"\n` +
      'Directory: (root)\n' +
      `Output (stdout and stderr combined): ${output}\n` +
      'Execution Error: (none)\n' +
      'Exit Code: 0\n' +
      'Signal: (none)\n' +
      `Process Group PGID: ${pid}`;
    const shellRecord = (pid: number, output?: string) => {
      const text = shellText(pid, output);
      return [
        {
          type: 'system',
          subtype: 'ui_telemetry',
          systemPayload: {
            uiEvent: {
              'event.name': 'tool_call',
              call_id: 'call_slow',
              content_length: text.length,
              raw_content_length: text.length,
              raw_estimated_tokens: Math.ceil(text.length / 4),
              processed_estimated_tokens: Math.ceil((text.length + 64) / 4),
            },
          },
        },
        {
          type: 'tool_result',
          message: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'call_slow',
                  name: 'run_shell_command',
                  response: { output: text },
                },
              },
            ],
          },
        },
      ];
    };
    const normalizedShell = (
      pid: number,
      volatile?: Volatile,
      output?: string,
    ) =>
      normalize(shellRecord(pid, output), '/workspace', '/scratch', volatile);
    expect(shellText(999).length % 4).toBe(0);
    // Without the scenario's keys the counts follow the pid's width; with
    // them the records compare, while the PGID text is scrubbed either way.
    // シナリオ用のキー指定がなければサイズ値は pid の桁数に従って変わり（不一致）、指定すれば一致する。
    // PGID の文字列自体はどちらの場合も置換される。
    expect(normalizedShell(999)).not.toEqual(normalizedShell(1000));
    expect(JSON.stringify(normalizedShell(999))).toContain(
      'Process Group PGID: <PGID>',
    );
    expect(normalizedShell(999, FOREGROUND_SHELL_VOLATILE)).toEqual(
      normalizedShell(1000, FOREGROUND_SHELL_VOLATILE),
    );
    // A real output difference still compares unequal, so widening the keys
    // to 'output' cannot quietly retire what the scenario detects. The
    // replacement keeps the length, leaving the text as the only difference.
    // 本物の出力の違いは引き続き不一致になる。これにより、除外キーを 'output' まで広げて
    // シナリオが検出すべき差を黙って消してしまう変更を防ぐ。置換後の文字列は同じ長さなので、
    // 差はテキストだけになる。
    expect(normalizedShell(999, FOREGROUND_SHELL_VOLATILE)).not.toEqual(
      normalizedShell(999, FOREGROUND_SHELL_VOLATILE, 'queue-noX'),
    );
  });
});

/**
 * Each request body as the client sent it, without the date reminder: every
 * message field, `reasoning_content` included, the tools offered and the
 * sampling options. `stream` picks the model's rounds or the side requests,
 * such as a Goal check.
 *
 * 日本語
 * クライアントが送ったそのままの各リクエスト本文から、日付リマインダーだけを除いたもの。
 * `reasoning_content` を含むすべてのメッセージフィールド、提示したツール一覧、サンプリング設定も含む。
 * `stream` が true ならモデルラウンド、false なら Goal 判定などのサイドリクエストを選ぶ。
 * 【補足】scenario.agent があれば送り主（leader / helper）ごとにグループ化して名前順に並べる。
 * エージェント間の送信順は実行ごとにぶれるが、各エージェント内の順序は保たれるので比較が安定する。
 * 日付リマインダーを除いた結果、空になったメッセージは丸ごと取り除く。
 */
function modelRequests(
  server: FakeOpenAIServer,
  dir: string,
  scratch: string,
  scenario: Scenario,
  stream = true,
): unknown[] {
  const sent = server.requests.filter(
    (request) => (request.body['stream'] === true) === stream,
  );
  const agentOf = (request: (typeof sent)[number]) =>
    scenario.agent?.((request.body['messages'] ?? []) as JsonObject[]) ?? '';
  const agents = [...new Set(sent.map(agentOf))].sort();
  return agents
    .flatMap((name) => sent.filter((request) => agentOf(request) === name))
    .map((request) =>
      normalize(
        {
          ...request.body,
          messages: ((request.body['messages'] ?? []) as JsonObject[])
            .map((message) => ({
              ...message,
              content: Array.isArray(message['content'])
                ? message['content'].filter((part) => !isDateReminder(part))
                : message['content'],
            }))
            .filter(
              (message) =>
                !Array.isArray(message.content) || message.content.length > 0,
            ),
        },
        dir,
        scratch,
        scenario.volatile,
      ),
    );
}

/** The session's chat records: what was said, run and reported, in order. （セッションのチャット記録。発言・実行・報告された内容を順番どおりに返す） */
// 【補足】ランタイムディレクトリ配下の chats/*.jsonl（CLI の chatRecording 設定で書かれる会話ログ）を読み、
// 比較に意味のあるフィールドだけを取り出して正規化する。新旧ループで「記録の中身」も同じであることを確かめるため。
function sessionRecords(
  runtimeDir: string,
  dir: string,
  scratch: string,
  volatile?: Volatile,
): unknown[] {
  return files(runtimeDir)
    .filter((file) => file.endsWith('.jsonl') && file.includes('chats'))
    .flatMap((file) =>
      readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as JsonObject),
    )
    .map((record) =>
      normalize(
        {
          type: record['type'],
          subtype: record['subtype'],
          message: record['message'],
          toolCallResult: record['toolCallResult'],
          systemPayload: record['systemPayload'],
          usageMetadata: record['usageMetadata'],
          model: record['model'],
          contextWindowSize: record['contextWindowSize'],
        },
        dir,
        scratch,
        volatile,
      ),
    );
}

// 【補足】settings.json の hooks 設定を作るヘルパー。指定イベント（UserPromptSubmit、Stop など）で
// ワークスペース内の node スクリプトを実行させる。
const hooks = (event: string, script: string) => ({
  [event]: [
    {
      matcher: '*',
      hooks: [{ type: 'command', command: `node ${script}` }],
    },
  ],
});

// 【補足】QWEN_E2E_RENDERER 環境変数で選ばれたレンダラー（'ink' | 'opentui'）。../renderer-matrix.ts 参照。
const renderer = pickE2eRenderer();
// 【補足】Docker/Podman サンドボックスでは PTY 経由の TUI 操作ができないため、TUI スイートごとスキップする。
const describeTui = IS_CONTAINER_SANDBOX ? describe.skip : describe;
const SUITE = `${renderer === 'ink' ? 'Ink' : 'OpenTUI'} TUI agent loop parity (experimental.unifiedAgentLoop)`;

describeTui(SUITE, () => {
  // 【補足】各テストで使う偽サーバー・TUI セッション・一時ディレクトリ。run() のたびに作り直し、
  // afterEach で必ず後片付けする（テストが途中で失敗しても子プロセスや一時ファイルを残さないため）。
  let server: FakeOpenAIServer | undefined;
  let session: InteractiveSession | undefined;
  let scratch: string | undefined;

  afterEach(async () => {
    await session?.close();
    session = undefined;
    await server?.close();
    server = undefined;
    if (scratch) rmSync(scratch, { recursive: true, force: true });
    scratch = undefined;
  });

  // 【補足】シナリオを 1 回（1 arm）実行して結果を集める中核関数。
  // shared=true で共有ループ、kernel=true でさらにイベントバス・カーネルを有効にする。手順:
  //   1. 前回のセッション/サーバー/一時ディレクトリを片付け、新しい workspace/home/runtime を作る。
  //   2. 隔離した settings.json（認証は openai、フォルダ信頼オフ、会話記録オン等）を書く。
  //   3. 偽 OpenAI サーバーを起動し、scenario.reply / sideReply で応答させる。
  //   4. 親の環境変数を引き継がない（inheritEnv: false）TUI を PTY で起動する。
  //   5. 初期化とスラッシュコマンドの読み込み完了を待ってから、プロンプトを順に送り、
  //      承認・Esc・キュー入力・Ctrl+Y 再試行などの操作を台本どおり行う。
  //   6. /quit で終了させ、リクエスト・記録・デバッグログの集計を Run として返す。
  async function run(
    scenario: Scenario,
    shared: boolean,
    kernel = false,
  ): Promise<Run> {
    await session?.close();
    await server?.close();
    if (scratch) rmSync(scratch, { recursive: true, force: true });
    scratch = mkdtempSync(join(tmpdir(), 'qwen-tui-agent-loop-parity-'));
    const workspace = join(scratch, 'workspace');
    const home = join(scratch, 'home');
    const runtimeDir = join(scratch, 'runtime');
    for (const directory of [workspace, home, runtimeDir])
      mkdirSync(directory, { recursive: true });
    for (const [file, content] of Object.entries(scenario.files ?? {}))
      writeFileSync(join(workspace, file), content);
    const json = (file: string, value: unknown) =>
      writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
    json(join(home, 'settings.json'), {
      $version: 4,
      ...scenario.settings,
      security: {
        auth: { selectedType: 'openai' },
        folderTrust: { enabled: false },
      },
      general: {
        enableAutoUpdate: false,
        showSessionRecap: false,
        chatRecording: true,
      },
      ui: { enableFollowupSuggestions: false },
      memory: E2E_MEMORY_SETTINGS_DEFAULTS,
      experimental: { mods: false },
    });
    // 【補足】システム設定・システム既定値も空のファイルに差し替え、開発者のマシンの設定が混ざらないようにする。
    for (const file of ['system.json', 'defaults.json'])
      json(join(scratch, file), { $version: 4 });

    const { disconnectOn } = scenario;
    // 【補足】切断シナリオ用。最初の応答チャンクが画面に見えるまで、サーバーの送信を止めておく合図。
    const firstChunkRead = deferred();
    let streamingIndex = 0;
    // 【補足】偽サーバーのハンドラー。stream=false（メモリ選択や Goal 判定などの補助リクエスト）には
    // sideReply か既定の空メモリ JSON を返し、stream=true（モデルラウンド）には scenario.reply を返す。
    // 切断シナリオでは最初の応答に「1 チャンク送ったら holdUntil まで待ち、2 チャンク目で切断」を付ける。
    server = await startFakeOpenAIServer(async ({ body }) => {
      if (body['stream'] !== true) {
        return (
          scenario.sideReply?.(body) ?? {
            content: '{"selected_memories":[]}',
          }
        );
      }
      const index = streamingIndex++;
      const response = await scenario.reply(
        (body['messages'] ?? []) as JsonObject[],
        workspace,
        index,
      );
      if (index === 0 && disconnectOn) {
        return {
          ...response,
          holdAfterChunks: 1,
          holdUntil: firstChunkRead.promise,
          disconnectAfterContentChunks: 2,
        };
      }
      return response;
    });
    session = await InteractiveSession.start({
      cwd: workspace,
      cols: 100,
      rows: 50,
      inheritEnv: false,
      env: {
        PATH: process.env['PATH'],
        HOME: scratch,
        QWEN_HOME: home,
        QWEN_RUNTIME_DIR: runtimeDir,
        QWEN_CODE_SYSTEM_SETTINGS_PATH: join(scratch, 'system.json'),
        QWEN_CODE_SYSTEM_DEFAULTS_PATH: join(scratch, 'defaults.json'),
        TERM: 'xterm-256color',
        LANG: 'en_US.UTF-8',
        QWEN_CODE_LANG: 'en',
        QWEN_SANDBOX: 'false',
        QWEN_CODE_DISABLE_CRON: '1',
        QWEN_CODE_SKIP_UPDATE_CHECK_ONCE: 'true',
        QWEN_CODE_MODELS_DEV_REFRESH: 'off',
        QWEN_DEBUG_LOG_FILE: '1',
        NO_PROXY: 'localhost,127.0.0.1',
        no_proxy: 'localhost,127.0.0.1',
        ...scenario.env,
        // Force every arm explicitly: the nightly legs export these switches
        // and InteractiveSession forwards them into the isolated env, so the
        // control arm must pin them off rather than rely on an empty env.
        // すべての実行でスイッチを明示的に固定する。nightly のジョブはこれらを export しており、
        // InteractiveSession が隔離 env にも転送するので、比較対象（control）の実行は
        // 「env が空だからオフ」に頼らず、明示的に '0' を指定しなければならない。
        QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP: shared ? '1' : '0',
        QWEN_CODE_ENABLE_EVENT_BUS_AGENT_LOOP: kernel ? '1' : '0',
      },
      args: [
        '--auth-type',
        'openai',
        '--openai-api-key',
        'fake-key',
        '--openai-base-url',
        server.baseUrl,
        '--model',
        'fake-model',
        '--approval-mode',
        scenario.approvalMode ?? 'yolo',
      ],
    });
    await until(
      async () => !(await session!.viewport()).includes('Initializing...'),
      'initialization completes',
    );
    // Both renderers load slash commands and skills asynchronously after the
    // prompt renders; probing `/` ensures both CommandService and input focus
    // are ready before the first prompt is typed (#16787, #17131). The signal
    // is the completion list's own `(<n>/<total>)` counter, which cannot show
    // early: the command list starts empty and is filled only once
    // CommandService.create resolves, and the counter is printed only while
    // that list holds more than MAX_SUGGESTIONS_TO_SHOW entries. Suggestion
    // labels carry no leading `/` (they read `status (about)`), so a command
    // name cannot be awaited as a literal.
    //
    // 日本語
    // どちらのレンダラーも、プロンプト描画後にスラッシュコマンドとスキルを非同期に読み込む。
    // `/` を打って確かめることで、CommandService と入力フォーカスの両方が準備できてから
    // 最初のプロンプトを入力できる（#16787, #17131）。合図は補完リストの `(<n>/<total>)` カウンター。
    // コマンド一覧は空で始まり CommandService.create が解決して初めて埋まり、カウンターは一覧が
    // MAX_SUGGESTIONS_TO_SHOW 件を超えるときだけ表示されるので、早すぎるタイミングでは出ない。
    // 候補ラベルには先頭の `/` が付かない（`status (about)` のように表示される）ため、
    // コマンド名を文字列として待つことはできない。
    // 【補足】確認後は Backspace（'\x7f'）で `/` を消し、入力欄が空に戻ったことを確かめる。
    session.pressKey('/');
    await until(
      async () =>
        (await session!.viewport())
          .split('\n')
          .some((line) => /^\(\d+\/\d+\)$/.test(line.trim())),
      'slash commands load',
      30_000,
      () => session!.viewport(),
    );
    session.pressKey('\x7f');
    await until(
      async () => (await session!.viewport()).includes('Type your message'),
      'input clears',
      30_000,
      () => session!.viewport(),
    );
    await session.idle(300, 5_000);

    const streamingCount = () =>
      server!.requests.filter((request) => request.body['stream'] === true)
        .length;
    const sideCount = () =>
      server!.requests.filter((request) => request.body['stream'] !== true)
        .length;

    // A turn is over once its expected requests have completed and the
    // spinner stops (#16787, #16947, #17131).
    // ターンの終了とは、期待するリクエストがすべて完了し、スピナーが止まったこと（#16787, #16947, #17131）。
    // 【補足】判定手順:
    //   1. shows 指定があれば、その文言が画面に出るまで待つ。
    //   2. ストリーミングリクエストが最低件数に達し、全リクエストの接続が閉じる（closedAt が入る）まで待つ。
    //   3. 画面出力が 2 秒間止まるまで待つ（スピナー停止の代わり）。
    //   4. その間に新しいリクエストが始まっていないか、もう一度すべて閉じたことを確認し、最後に 1 秒の静止を待つ。
    // 画面だけで判断すると、描画が止まった直後に次のリクエストが始まるケースを取りこぼすため二重に確認している。
    const turnEnds = async (minStreamingRequests: number) => {
      await sleep(500);
      if (scenario.shows) {
        await until(
          async () => (await session!.screen()).includes(scenario.shows!),
          'expected screen text',
          30_000,
          () => session!.viewport(),
        );
      }
      await until(
        () =>
          streamingCount() >= minStreamingRequests &&
          server!.requests.every(
            (request) => request.transport.closedAt !== undefined,
          ),
        'model requests complete',
        TURN_BUDGET,
        () => session!.viewport(),
      );
      await session!.idle(2_000, 90_000);
      await until(
        () =>
          server!.requests.every(
            (request) => request.transport.closedAt !== undefined,
          ),
        'model requests settle',
        TURN_BUDGET,
        () => session!.viewport(),
      );
      await session!.idle(1_000, 30_000);
    };

    // 【補足】プロンプトを 1 つずつ送り、シナリオが指定する操作（切断・承認・Esc・キュー入力・再試行）を行う。
    for (const [index, prompt] of scenario.prompts.entries()) {
      await session.send(prompt);
      // 【補足】切断シナリオ: 最初のチャンクが画面に出たのを確認してからサーバーを再開させ、切断させる。
      // finally で必ず resolve するので、待機が失敗してもサーバー側が永遠に止まったままにはならない。
      if (index === 0 && disconnectOn) {
        try {
          await until(
            async () => (await session!.viewport()).includes(disconnectOn),
            'the first response chunk is visible',
          );
        } finally {
          firstChunkRead.resolve();
        }
      }
      for (const { answer, settled } of scenario.approvals ?? []) {
        // The viewport, not the whole output, which still holds the
        // previous approval.
        // 出力全体ではなく現在の表示範囲（viewport）を見る。出力全体には前回の承認ダイアログが残っているため。
        // 【補足】Enter（'\r'）で許可、Esc（'\x1b'）で拒否する。
        await until(
          async () => (await session!.viewport()).includes(APPROVAL_PROMPT),
          'the approval opens',
          30_000,
          () => session!.viewport(),
        );
        await session.idle(500, 10_000);
        session.pressKey(answer === 'allow' ? '\r' : '\x1b');
        await until(
          settled
            ? () => settled(workspace)
            : async () =>
                !(await session!.viewport()).includes(APPROVAL_PROMPT),
          'the approval closes',
          30_000,
          () => session!.viewport(),
        );
      }
      if (scenario.cancelOn) {
        await until(
          async () => (await session!.viewport()).includes(scenario.cancelOn!),
          'the tool starts',
        );
        // Let the tool start before Esc reaches it.
        // Esc が届く前にツールが実行を開始できるよう少し待つ。
        await sleep(1_500);
        session.pressKey('\x1b');
      }
      if (scenario.queue) {
        await until(
          async () => (await session!.viewport()).includes(scenario.queue!.on),
          'the tool starts',
        );
        await sleep(1_000);
        await session.send(scenario.queue.input);
      }
      // 【補足】このプロンプトの後に完了しているべきストリーミングリクエスト数:
      //   - requests=0（フックでブロックされる等）→ 0
      //   - 後続ターンや再試行があるシナリオ → まずはプロンプト数ぶん（index + 1）だけ待ち、残りは後で待つ
      //   - 最後のプロンプト → シナリオの総数 requests
      //   - それ以外 → index + 1
      const expectedAfterPrompt =
        scenario.requests === 0
          ? 0
          : scenario.laterTurns || scenario.retries
            ? index + 1
            : index === scenario.prompts.length - 1
              ? scenario.requests
              : index + 1;
      await turnEnds(expectedAfterPrompt);
      // 【補足】再試行シナリオ: 「Press Ctrl+Y to retry」が出たら Ctrl+Y（'\x19'）を押し、
      // リクエストが 1 件増える（最後の再試行ならシナリオ総数に達する）までターン終了を待つ。
      for (let retry = 0; retry < (scenario.retries ?? 0); retry++) {
        await until(
          async () =>
            (await session!.viewport()).includes('Press Ctrl+Y to retry'),
          'the failed turn is ready to retry',
          30_000,
          () => session!.viewport(),
        );
        const before = streamingCount();
        session.pressKey('\x19');
        const expectedAfterRetry =
          retry === (scenario.retries ?? 0) - 1
            ? scenario.requests
            : before + 1;
        await turnEnds(expectedAfterRetry);
      }
    }
    // 【補足】後続ターンのあるシナリオ: セッションが自発的に始めるターンのリクエストが揃うまで待つ。
    if (scenario.laterTurns) {
      await until(
        () =>
          streamingCount() >= scenario.requests &&
          (scenario.sideRequests === undefined ||
            sideCount() >= scenario.sideRequests),
        'the session starts its later turns',
        LATER_TURN_BUDGET,
        () => session!.viewport(),
      );
      await turnEnds(scenario.requests);
    }

    // 【補足】画面を保存してから /quit で終了させる。終了後にデバッグログ（runtime/debug/）を読み、
    // 共有ループ・カーネルで何ラウンド/何バッチ実行されたかを数える。
    const screen = await session.screen();
    await session.send('/quit');
    await until(
      () => session!.exitResult() !== undefined,
      '/quit exits the TUI',
    );
    const debugLog = readDebugLogs(runtimeDir);
    return {
      requests: modelRequests(server, workspace, scratch, scenario),
      sideRequests: modelRequests(server, workspace, scratch, scenario, false),
      records: sessionRecords(
        runtimeDir,
        workspace,
        scratch,
        scenario.volatile,
      ),
      screen,
      sharedRounds: debugLog.split(SHARED_ROUND_LOG).length - 1,
      sharedBatches: debugLog.split(SHARED_BATCH_LOG).length - 1,
      sharedSubagentBatches:
        debugLog.match(SHARED_SUBAGENT_BATCH_LOG)?.length ?? 0,
      kernelRounds: countKernelRounds(debugLog),
    };
  }

  // 【補足】偽モデルが返すツール呼び出し（tool call）を作る短縮ヘルパー。id は provider 側の呼び出し ID。
  const read = (file: string, id: string) =>
    fakeToolCall('read_file', { file_path: file }, id);
  const write = (file: string, content: string, id: string) =>
    fakeToolCall('write_file', { file_path: file, content }, id);

  // The teammate scenario's helper, told apart by its task, which only the
  // helper's user messages carry; the leader's carry it inside its tool call.
  // チームメイト系シナリオのヘルパー（サブエージェント）を識別する目印。この文字列を
  // user メッセージに持つのはヘルパーだけで、リーダーはツール呼び出しの引数の中に持つだけである。
  const HELPER_TASK = 'HELPER TASK:';
  const isHelper = (messages: JsonObject[]) =>
    messages.some(
      (message) =>
        message['role'] === 'user' &&
        JSON.stringify(message['content']).includes(HELPER_TASK),
    );
  // The Goal scenario's check, told apart by its system prompt.
  // Goal シナリオの達成判定リクエスト。システムプロンプト（'Goal Verifier' を含む）で見分ける。
  const isGoalCheck = (body: JsonObject) =>
    JSON.stringify(
      ((body['messages'] ?? []) as JsonObject[])[0]?.['content'],
    ).includes('Goal Verifier');
  // 【補足】外から resolve() できる Promise を作る（Java の CompletableFuture に近い）。
  // `let resolve!:` の `!` は「代入は後で必ず行われる」と TypeScript に伝える明確代入アサーション。
  // const で定義しているが、上の run() が実際に呼ばれるのはテスト実行時（この行の評価後）なので参照できる。
  const deferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => (resolve = done));
    return { promise, resolve };
  };
  // 【補足】チームメイトシナリオで「リーダーが待機の返答を返した」ことを知らせる合図。シナリオ内で作り直す。
  let leaderWaiting = deferred();
  // 【補足】切断シナリオで、切断前と再試行後の両方の応答の先頭に出す文言。画面でこれを待って切断する。
  const retryPrefix = 'A clockwork fox ';

  // 【補足】全シナリオの一覧。単純な応答から、ツール・承認・キャンセル・切断・再試行・フック・
  // Goal・バックグラウンドシェル・cron・チームメイトまで、エージェントループの主要な経路を網羅する。
  // reply() は「履歴中のツール結果の数」や「何番目のリクエストか」で次の応答を決める決定的な台本。
  const allScenarios: Scenario[] = [
    {
      name: 'plain text',
      requests: 1,
      rounds: 1,
      batches: 0,
      prompts: ['Say hello.'],
      reply: () => ({ content: 'Hello there.' }),
    },
    {
      name: 'streamed text and a thought',
      requests: 1,
      rounds: 1,
      batches: 0,
      prompts: ['Think, then answer.'],
      reply: () => ({
        reasoningChunks: ['Weighing ', 'the options.'],
        contentChunks: ['Hel', 'lo ', 'there.'],
        usage: { prompt_tokens: 40, completion_tokens: 9, total_tokens: 49 },
      }),
      recorded: '"totalTokenCount":49',
    },
    {
      // The second request replays the assistant turn that carried the
      // reasoning, so its `reasoning_content` is compared.
      // 2 回目のリクエストは思考（reasoning）を含んだアシスタントのターンを履歴として送り直すので、
      // その `reasoning_content` も比較対象になる。
      name: 'a thought before a tool',
      requests: 2,
      rounds: 2,
      batches: 1,
      prompts: ['Think, then read the readme.'],
      files: { 'readme.txt': 'readme body\n' },
      sent: '"reasoning_content":"Deciding to read."',
      reply: (messages, dir) =>
        toolResults(messages) === 0
          ? {
              reasoningChunks: ['Deciding ', 'to read.'],
              toolCalls: [read(join(dir, 'readme.txt'), 'call_think_read')],
            }
          : { content: 'It says readme body.' },
    },
    {
      name: 'one tool',
      requests: 2,
      rounds: 2,
      batches: 1,
      prompts: ['Read the readme.'],
      files: { 'readme.txt': 'readme body\n' },
      reply: (messages, dir) =>
        toolResults(messages) === 0
          ? { toolCalls: [read(join(dir, 'readme.txt'), 'call_read')] }
          : { content: 'It says readme body.' },
    },
    {
      name: 'two reads in one response',
      requests: 2,
      rounds: 2,
      batches: 1,
      prompts: ['Read both files.'],
      files: { 'a.txt': 'alpha\n', 'b.txt': 'beta\n' },
      reply: (messages, dir) =>
        toolResults(messages) === 0
          ? {
              toolCalls: [
                read(join(dir, 'a.txt'), 'call_a'),
                read(join(dir, 'b.txt'), 'call_b'),
              ],
            }
          : { content: 'Both read.' },
    },
    {
      // The second response repeats the first call's provider id and
      // arguments next to a fresh call, so the batch answers the replay.
      // 2 回目の応答は、1 回目の呼び出しと同じ provider ID・引数の呼び出しを新しい呼び出しと並べて返す。
      // バッチは再送（replay）された呼び出しには「処理済み」と答える。
      // 【補足】モデルが同じツール呼び出しを重複して返しても二重実行しないことを確かめるシナリオ。
      name: 'a replayed call next to a fresh one',
      // OpenTUI's current path runs the replay again; the batch answers it.
      // OpenTUI の従来経路は再送分をもう一度実行するが、共有ループのバッチは「処理済み」と答える（意図的な差分）。
      openTuiSends: 'was already handled',
      requests: 3,
      rounds: 3,
      batches: 2,
      prompts: ['Read a, then b.'],
      files: { 'a.txt': 'alpha\n', 'b.txt': 'beta\n' },
      reply: (messages, dir) => {
        const done = toolResults(messages);
        if (done === 0)
          return { toolCalls: [read(join(dir, 'a.txt'), 'call_replayed')] };
        if (done === 1)
          return {
            toolCalls: [
              read(join(dir, 'a.txt'), 'call_replayed'),
              read(join(dir, 'b.txt'), 'call_fresh'),
            ],
          };
        return { content: 'Both read.' };
      },
    },
    {
      // Declining the second approval cancels its call and ends the turn.
      // 2 回目の承認を拒否すると、その呼び出しはキャンセルされターンが終わる（3 回目のリクエストは飛ばない）。
      name: 'an approved write, then a declined one',
      requests: 2,
      rounds: 2,
      batches: 2,
      approvalMode: 'default',
      approvals: [
        {
          answer: 'allow',
          settled: (dir) =>
            existsSync(join(dir, 'a.txt')) &&
            readFileSync(join(dir, 'a.txt'), 'utf8') === 'a body\n',
        },
        { answer: 'deny' },
      ],
      prompts: ['Write a, then b.'],
      recorded: 'a body',
      reply: (messages, dir) =>
        toolResults(messages) === 0
          ? { toolCalls: [write(join(dir, 'a.txt'), 'a body\n', 'call_a')] }
          : toolResults(messages) === 1
            ? {
                toolCalls: [write(join(dir, 'b.txt'), 'b body\n', 'call_b')],
              }
            : { content: 'Should not be asked.' },
    },
    {
      // A foreground subagent's write waits for approval; the TUI answers it
      // from outside the subagent's frames, which the approval restores.
      // フォアグラウンドのサブエージェントによる書き込みは承認待ちになる。TUI はサブエージェントの
      // 実行フレームの外側からそれに答え、承認によってサブエージェントの実行状態が復元される。
      // 【補足】requests=4 はリーダー 2 回 + ヘルパー 2 回。agent でリーダー/ヘルパー別に比較する。
      name: "a subagent's write approved in the TUI",
      requests: 4,
      rounds: 2,
      batches: 1,
      subagentBatches: 1,
      approvalMode: 'default',
      approvals: [
        {
          answer: 'allow',
          settled: (dir) =>
            existsSync(join(dir, 'a.txt')) &&
            readFileSync(join(dir, 'a.txt'), 'utf8') === 'a body\n',
        },
      ],
      prompts: ['Have a helper write a.'],
      agent: (messages) => (isHelper(messages) ? 'helper' : 'leader'),
      recorded: 'The helper wrote a.',
      reply: (messages, dir) =>
        isHelper(messages)
          ? toolResults(messages) === 0
            ? { toolCalls: [write(join(dir, 'a.txt'), 'a body\n', 'call_a')] }
            : { content: 'Wrote a.' }
          : toolResults(messages) === 0
            ? {
                toolCalls: [
                  fakeToolCall(
                    'agent',
                    {
                      subagent_type: 'general-purpose',
                      description: 'Write a',
                      prompt: `${HELPER_TASK} Write a.`,
                      run_in_background: false,
                    },
                    'call_helper',
                  ),
                ],
              }
            : { content: 'The helper wrote a.' },
    },
    {
      // Esc while the command runs cancels it and ends the turn.
      // コマンド実行中に Esc を押すとキャンセルされ、ターンが終わる（結果をモデルへ返す 2 回目のリクエストは飛ばない）。
      name: 'a shell command cancelled while it runs',
      requests: 1,
      rounds: 1,
      batches: 1,
      cancelOn: 'waiting-for-esc',
      prompts: ['Run the slow command.'],
      reply: () => ({
        toolCalls: [
          fakeToolCall(
            'run_shell_command',
            {
              command:
                'echo waiting-for-esc && node -e "setTimeout(() => {}, 60000)"',
              is_background: false,
            },
            'call_slow',
          ),
        ],
      }),
    },
    {
      name: 'an edit cut off by the output limit',
      // The client asks again for the cut-off call inside its round.
      // 出力上限（finishReason: 'length'）で途中切れになった呼び出しは、クライアントが同じラウンド内で
      // もう一度モデルに求める。そのため rounds=2 に対して requests=3 になる。
      // 【補足】arguments の JSON が閉じていない（壊れた）ツール呼び出しを返して再現している。
      requests: 3,
      rounds: 2,
      batches: 1,
      prompts: ['Write the notes.'],
      reply: (messages, dir) =>
        toolResults(messages) === 0
          ? {
              toolCalls: [
                {
                  id: 'call_cut',
                  type: 'function',
                  function: {
                    name: 'write_file',
                    arguments: `{"file_path":${JSON.stringify(join(dir, 'notes.txt'))},"content":"line one\\nline thr`,
                  },
                },
              ],
              finishReason: 'length',
            }
          : { content: 'Understood.' },
    },
    {
      // 【補足】ストリームが途中で切断され、クライアントが自動再試行するシナリオ。再試行は同じラウンド内なので
      // rounds=1, requests=2。再試行リクエストには「接続が途中で切れた」旨の文言が含まれる（sent で確認）。
      name: 'a stream that drops and is retried',
      sent: 'The connection dropped mid-response.',
      requests: 2,
      rounds: 1,
      batches: 0,
      prompts: ['Tell me a story.'],
      disconnectOn: retryPrefix.trimEnd(),
      reply: (_messages, _dir, index) =>
        index === 0
          ? { contentChunks: [retryPrefix, ''] }
          : { contentChunks: [retryPrefix, 'followed the moon.'] },
    },
    {
      name: 'two prompts in one session',
      requests: 2,
      rounds: 2,
      batches: 0,
      prompts: ['First question.', 'Second question.'],
      reply: (messages) => ({ content: `Answer ${userTurns(messages)}.` }),
    },
    {
      name: 'a model error',
      requests: 1,
      rounds: 1,
      batches: 0,
      prompts: ['Fail please.'],
      reply: () => ({ errorContent: 'upstream exploded' }),
    },
    {
      // 【補足】モデルエラー後にユーザーが Ctrl+Y で再試行するシナリオ。手動の再試行は新しいラウンドとして数える。
      name: 'a retry after a model error',
      requests: 2,
      rounds: 2,
      batches: 0,
      prompts: ['Fail once.'],
      retries: 1,
      recorded: 'Recovered.',
      reply: (_messages, _dir, index) =>
        index === 0
          ? { errorContent: 'upstream exploded' }
          : { content: 'Recovered.' },
    },
    {
      name: 'a retry that fails again',
      requests: 3,
      rounds: 3,
      batches: 0,
      prompts: ['Fail twice.'],
      retries: 2,
      recorded: 'Recovered.',
      reply: (_messages, _dir, index) =>
        index < 2
          ? { errorContent: 'upstream exploded' }
          : { content: 'Recovered.' },
    },
    {
      // The retried tool-result round calls another tool, whose batch the
      // retry's turn runs and continues.
      // 再試行したツール結果のラウンドが別のツールを呼ぶ。そのバッチは再試行のターンが実行し、続行する。
      // 【補足】流れ: a を読む → 結果を返すラウンドでエラー → Ctrl+Y → b を読む → 完了。
      name: 'a retried tool-result round that calls a tool',
      requests: 4,
      rounds: 4,
      batches: 2,
      prompts: ['Read both files.'],
      files: { 'a.txt': 'alpha\n', 'b.txt': 'beta\n' },
      retries: 1,
      recorded: 'Both read.',
      reply: (_messages, dir, index) =>
        index === 0
          ? { toolCalls: [read(join(dir, 'a.txt'), 'call_a')] }
          : index === 1
            ? { errorContent: 'upstream exploded' }
            : index === 2
              ? { toolCalls: [read(join(dir, 'b.txt'), 'call_b')] }
              : { content: 'Both read.' },
    },
    {
      // Input submitted while a tool runs goes out with its result.
      // ツール実行中に送信した入力は、そのツール結果と一緒にモデルへ送られる。
      name: 'input queued while a tool runs',
      requests: 2,
      rounds: 2,
      batches: 1,
      prompts: ['Run the slow command.'],
      volatile: FOREGROUND_SHELL_VOLATILE,
      queue: { on: 'queue-now', input: 'Also mention the weather.' },
      sent: 'Also mention the weather.',
      reply: (messages) =>
        toolResults(messages) === 0
          ? {
              toolCalls: [
                fakeToolCall(
                  'run_shell_command',
                  {
                    command:
                      'echo queue-now && node -e "setTimeout(() => {}, 5000)"',
                    is_background: false,
                  },
                  'call_slow',
                ),
              ],
            }
          : { content: 'Done, and it is sunny.' },
    },
    {
      // The first continuation stops on its own; the second reads the
      // forecast and then proposes that the Goal is complete, which the
      // check accepts.
      // 1 回目の継続は自分で止まり、2 回目の継続が予報を読んでから Goal の完了を提案し、
      // 達成判定（Goal check）がそれを受け入れる。
      // 【補足】/goal は目標を設定し、達成するまでセッションが自動でターンを続ける機能。
      // 判定は非ストリーミングのサイドリクエスト（sideReply）で偽サーバーが accept を返す。
      name: 'a Goal its second continuation completes',
      recorded: 'verifier_accept',
      requests: 3,
      rounds: 3,
      batches: 2,
      prompts: ['/goal Report the weather.'],
      files: { 'forecast.txt': 'sunny\n' },
      laterTurns: true,
      reply: (_messages, dir, index) =>
        index === 0
          ? { content: 'Checking the forecast.' }
          : index === 1
            ? { toolCalls: [read(join(dir, 'forecast.txt'), 'call_read')] }
            : {
                toolCalls: [
                  fakeToolCall(
                    'update_goal',
                    { status: 'complete', reason: 'The forecast is sunny.' },
                    'call_goal',
                  ),
                ],
              },
      sideRequests: 1,
      sideReply: (body) =>
        isGoalCheck(body)
          ? {
              content:
                '{"decision":"accept","reason":"The forecast was given."}',
            }
          : undefined,
      // When the Goal was set and last changed.
      // Goal を設定した時刻と最後に更新した時刻（実行ごとに変わるので除外）。
      volatile: { keys: ['createdAt', 'updatedAt'] },
    },
    {
      // The job outlasts the prompt, so its result starts a turn of its own,
      // which reads the job's log.
      // ジョブはプロンプトのターンより長く続くので、その結果が独自のターン（通知ターン）を始め、
      // そこでジョブのログを読む。
      name: 'a background shell whose result starts a notification turn',
      sent: '<task-notification>',
      requests: 4,
      rounds: 4,
      batches: 2,
      prompts: ['Run the job in the background.'],
      files: { 'job.log': 'job log\n' },
      laterTurns: true,
      recorded: 'The job is done.',
      // The job's task id, its process, the project's runtime directory and
      // the launch text's byte counts, which the process id's width sets.
      // ジョブのタスク ID、プロセス ID、プロジェクトのランタイムディレクトリ、
      // そしてプロセス ID の桁数で決まる起動メッセージのバイト数（いずれも実行ごとに変わる）。
      volatile: BACKGROUND_SHELL_VOLATILE,
      reply: (_messages, dir, index) =>
        index === 0
          ? {
              toolCalls: [
                fakeToolCall(
                  'run_shell_command',
                  {
                    command: 'sleep 3; echo job done',
                    description: 'Run the job',
                    is_background: true,
                  },
                  'call_job',
                ),
              ],
            }
          : index === 1
            ? { content: 'The job is running.' }
            : index === 2
              ? { toolCalls: [read(join(dir, 'job.log'), 'call_log')] }
              : { content: 'The job is done.' },
    },
    {
      // The job fires once, soon after the prompt, and its turn reads a file.
      // A fire during the prompt's turn waits for it to end, as any
      // notification does.
      // ジョブはプロンプトの直後に 1 回だけ発火し、そのターンでファイルを読む。
      // プロンプトのターン中に発火した場合は、他の通知と同様にターンの終了を待ってから始まる。
      // 【補足】env で cron を有効化し、QWEN_CODE_TEST_CRON_FAST / DELAY_MS で
      // 「1 秒後に発火」するテスト用の高速モードにしている（cron 式自体は年 1 回の値）。
      name: 'a cron job whose turn reads a file',
      // The fired prompt as a user message; the model's own call carries it
      // only as escaped arguments.
      // 発火したプロンプトが user メッセージとして送られたことを確認する。モデル自身の
      // ツール呼び出しにはエスケープされた引数としてしか現れないので、この形で区別できる。
      sent: '"text":"Read the readme."',
      requests: 4,
      rounds: 4,
      batches: 2,
      prompts: ['Remind me to read the readme.'],
      files: { 'readme.txt': 'readme body\n' },
      env: {
        QWEN_CODE_DISABLE_CRON: '0',
        QWEN_CODE_TEST_CRON_FAST: '1',
        QWEN_CODE_TEST_CRON_DELAY_MS: '1000',
      },
      laterTurns: true,
      recorded: 'It says readme body.',
      // The job's id.
      // ジョブの ID（実行ごとに変わるので <CRON> に置換）。
      volatile: {
        text: [
          [/(Scheduled (?:one-shot task )?)[0-9a-z]{8}(?= \()/g, '$1<CRON>'],
        ],
      },
      reply: (_messages, dir, index) =>
        index === 0
          ? {
              toolCalls: [
                fakeToolCall(
                  'cron_create',
                  {
                    cron: '0 0 1 1 *',
                    prompt: 'Read the readme.',
                    recurring: false,
                  },
                  'call_cron',
                ),
              ],
            }
          : index === 1
            ? { content: 'Scheduled.' }
            : index === 2
              ? { toolCalls: [read(join(dir, 'readme.txt'), 'call_read')] }
              : { content: 'It says readme body.' },
    },
    {
      // A teammate's final answer reaches the leader once its turn ended,
      // and starts a teammate turn, which reads a file.
      // チームメイト（ヘルパー）の最終回答は、リーダーのターンが終わった後にリーダーへ届き、
      // チームメイトターンを開始させる。そのターンでファイルを読む。
      // 【補足】リーダーの流れ: team_create → agent でヘルパー起動 → 「Waiting for the helper.」で
      // いったん終了 → ヘルパーの報告（HELPER REPORT）を受けて weather.txt を読み → 回答。
      // requests=6 はリーダー 5 回 + ヘルパー 1 回、rounds=5 はリーダーのラウンド数。
      name: 'a teammate report that starts a teammate turn',
      sent: '<teammate_message',
      requests: 6,
      rounds: 5,
      batches: 3,
      prompts: ['Ask a helper to check the weather.'],
      files: { 'weather.txt': 'sunny\n' },
      env: { QWEN_CODE_ENABLE_AGENT_TEAM: '1' },
      laterTurns: true,
      agent: (messages) => (isHelper(messages) ? 'helper' : 'leader'),
      recorded: 'The helper says it is sunny.',
      reply: (messages, dir) => {
        if (isHelper(messages)) {
          // Sending the leader's last request does not order the two replies.
          // Wait for its recorded answer before releasing the helper so the
          // strict transcript comparison has a deterministic causal order.
          // リーダーの最後のリクエストを送っただけでは、2 つの応答の順序は決まらない。
          // 厳密な記録比較のため因果順序を決定的にしたいので、リーダーの待機回答が記録に
          // 書かれるのを待ってからヘルパーを解放する。
          // 【補足】これが前述の「ヘルパー用ゲート」。上限は HELPER_GATE_BUDGET（超えると until が例外）。
          return leaderWaiting.promise.then(async () => {
            await until(
              () =>
                files(join(dir, '..', 'runtime'))
                  .filter(
                    (file) => file.endsWith('.jsonl') && file.includes('chats'),
                  )
                  .some((file) =>
                    readFileSync(file, 'utf8').includes(
                      '"text":"Waiting for the helper."',
                    ),
                  ),
              'the leader records its waiting answer',
              HELPER_GATE_BUDGET,
            );
            return { content: 'HELPER REPORT: it is sunny.' };
          });
        }
        if (JSON.stringify(messages).includes('HELPER REPORT'))
          return toolResults(messages) === 2
            ? { toolCalls: [read(join(dir, 'weather.txt'), 'call_read')] }
            : { content: 'The helper says it is sunny.' };
        switch (toolResults(messages)) {
          case 0:
            leaderWaiting = deferred();
            return {
              toolCalls: [
                fakeToolCall('team_create', { team_name: 'crew' }, 'call_team'),
              ],
            };
          case 1:
            return {
              toolCalls: [
                fakeToolCall(
                  'agent',
                  {
                    name: 'helper',
                    subagent_type: 'general-purpose',
                    description: 'Check the weather',
                    prompt: `${HELPER_TASK} Check the weather.`,
                  },
                  'call_helper',
                ),
              ],
            };
          default:
            leaderWaiting.resolve();
            return { content: 'Waiting for the helper.' };
        }
      },
    },
    {
      // 【補足】プロンプト送信時のフックが block を返すと、モデルへは何も送られない（requests=0）。
      // 送信も記録もないので、画面に理由（'not today'）が出ることだけを確認する。
      name: 'a UserPromptSubmit hook that blocks',
      requests: 0,
      rounds: 1,
      batches: 0,
      prompts: ['Do the blocked thing.'],
      settings: { hooks: hooks('UserPromptSubmit', 'block-prompt.mjs') },
      files: {
        'block-prompt.mjs':
          "process.stdout.write(JSON.stringify({ decision: 'block', reason: 'not today' }));\n",
      },
      shows: 'not today',
      reply: () => ({ content: 'Should not be asked.' }),
    },
    {
      // 【補足】ターン終了時の Stop フックが 1 回だけ block を返し、モデルにもう 1 回答えさせるシナリオ。
      // フックはマーカーファイルで 2 回目以降を素通りさせる。継続は同じラウンド内なので rounds=1, requests=2。
      name: 'a Stop hook that blocks once',
      requests: 2,
      rounds: 1,
      batches: 0,
      prompts: ['Answer, then keep going once.'],
      settings: { hooks: hooks('Stop', 'stop-once.mjs') },
      files: {
        'stop-once.mjs': [
          "import { existsSync, writeFileSync } from 'node:fs';",
          "const marker = 'stop-hook-fired';",
          'if (existsSync(marker)) process.stdout.write("{}");',
          'else {',
          "  writeFileSync(marker, '');",
          "  process.stdout.write(JSON.stringify({ decision: 'block', reason: 'Add a closing line.' }));",
          '}',
          '',
        ].join('\n'),
      },
      reply: (messages) => ({ content: `Reply ${userTurns(messages)}.` }),
    },
  ];

  // OpenTUI does not start turns of its own yet: no Goal continuation,
  // background notification, cron or teammate turn.
  // OpenTUI はまだ自発的なターン（Goal の継続、バックグラウンド通知、cron、チームメイトのターン）を
  // 始めないので、laterTurns のシナリオは Ink でのみ実行する。
  const scenarios = allScenarios.filter(
    (scenario) => renderer === 'ink' || !scenario.laterTurns,
  );

  // The byte-count case pins the constant; this pins each scenario's use of
  // it, which the parity run alone only notices when the two pids differ in
  // width.
  // バイト数のテスト（describe('normalize')）は定数そのものを固定し、こちらは各シナリオが
  // その定数を使っていることを固定する。パリティ実行だけでは、2 つの pid の桁数が違ったときにしか
  // 設定漏れに気づけないため。
  it('uses the normalizer the byte-count case pins', () => {
    const background = allScenarios.find(
      (candidate) =>
        candidate.name ===
        'a background shell whose result starts a notification turn',
    );
    expect(background?.volatile).toBe(BACKGROUND_SHELL_VOLATILE);
    const queued = allScenarios.find(
      (candidate) => candidate.name === 'input queued while a tool runs',
    );
    expect(queued?.volatile).toBe(FOREGROUND_SHELL_VOLATILE);
  });

  // Both edges of the ceiling: a trim lets a stalled leader expire the gate
  // into the 500-and-retry the parity count rejects, and no ceiling at all
  // lets a wedged leader hang the case to its timeout. The literal pin keeps
  // a mutation of the constant from moving the gate and this test together.
  //
  // 日本語
  // 上限の両端を確認する。短くしすぎると、停滞したリーダーがゲートを期限切れにして 500 → 再試行となり、
  // パリティのリクエスト数で失敗する。上限がまったく無いと、固まったリーダーがケースをタイムアウトまで
  // ハングさせる。リテラル値で固定しているのは、定数を書き換えたときにゲートとこのテストが
  // 一緒に動いてしまう（テストが気づかない）のを防ぐため。
  // 【補足】偽タイマー（vi.useFakeTimers）で時間を進め、実際に 90 秒待たずに次を確認する:
  //   1. リーダーの記録が無いまま上限直前まではヘルパーの応答が保留されている。
  //   2. 上限を過ぎると 'the leader records its waiting answer' で reject される。
  //   3. 記録ファイルに待機回答を書けば、ヘルパーは HELPER REPORT を返す。
  it('gives the helper gate the cross-turn budget', async () => {
    expect(HELPER_GATE_BUDGET).toBe(90_000);
    expect(TURN_BUDGET).toBeGreaterThan(HELPER_GATE_BUDGET);
    // The later-turns wait runs once per arm, and the case ceiling has to
    // cover all three arms plus the rest of the case.
    // 後続ターンの待機は実行（arm）ごとに 1 回走るので、ケース上限は 3 回分とその他の処理をカバーする必要がある。
    expect(LATER_TURN_BUDGET).toBe(150_000);
    expect(PARITY_CASE_OPTIONS.timeout).toBe(600_000);
    expect(PARITY_CASE_OPTIONS.timeout).toBeGreaterThanOrEqual(
      3 * LATER_TURN_BUDGET,
    );
    const scenario = allScenarios.find(
      (candidate) =>
        candidate.name === 'a teammate report that starts a teammate turn',
    )!;
    const gateScratch = mkdtempSync(join(tmpdir(), 'qwen-helper-gate-'));
    const transcript = join(gateScratch, 'runtime', 'chats', 'session.jsonl');
    mkdirSync(join(gateScratch, 'runtime', 'chats'), { recursive: true });
    writeFileSync(transcript, '{}\n');
    const previousWaiting = leaderWaiting;
    leaderWaiting = deferred();
    leaderWaiting.resolve();
    const helperReply = () =>
      Promise.resolve(
        scenario.reply(
          [{ role: 'user', content: `${HELPER_TASK} Check the weather.` }],
          join(gateScratch, 'workspace'),
          0,
        ),
      );
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const gateStart = Date.now();
      const reply = helperReply();
      let settledAt = 0;
      void reply.then(
        () => (settledAt = Date.now()),
        () => (settledAt = Date.now()),
      );
      await vi.advanceTimersByTimeAsync(HELPER_GATE_BUDGET - 1_000);
      expect(settledAt).toBe(0);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(settledAt - gateStart).toBeGreaterThanOrEqual(HELPER_GATE_BUDGET);
      await expect(reply).rejects.toThrow(
        'the leader records its waiting answer',
      );
      writeFileSync(
        transcript,
        '{"message":{"content":[{"text":"Waiting for the helper."}]}}\n',
      );
      await expect(helperReply()).resolves.toEqual({
        content: 'HELPER REPORT: it is sunny.',
      });
    } finally {
      vi.useRealTimers();
      leaderWaiting = previousWaiting;
      rmSync(gateScratch, { recursive: true, force: true });
    }
  });

  // 【補足】本体のパリティテスト。it.each でシナリオごとに 1 ケース生成し（'$name' はシナリオ名に置換）、
  // 同じシナリオを current（従来）/ shared（共有ループ）/ kernel（イベントバス）の 3 通りで実行して比較する:
  //   1. デバッグログの集計で、各実行が想定どおりの経路を通ったことを確認する。
  //   2. kernel と shared のリクエスト・記録が完全一致すること。
  //   3. 各実行のリクエスト数・画面・記録・送信内容がシナリオの期待どおりであること。
  //   4. shared と current のリクエスト・記録が完全一致すること（OpenTUI の意図的差分は例外扱い）。
  it.each(scenarios)('$name', PARITY_CASE_OPTIONS, async (scenario) => {
    const current = await run(scenario, false);
    const shared = await run(scenario, true);
    const kernel = await run(scenario, true, true);
    // Only the run with the setting on sends its rounds on the shared loop.
    // 共有ループでラウンドを送るのは、設定を有効にした実行だけである。
    expect(current.sharedRounds).toBe(0);
    expect(shared.sharedRounds).toBe(scenario.rounds);
    expect(current.sharedBatches).toBe(0);
    expect(shared.sharedBatches).toBe(scenario.batches);
    expect(current.sharedSubagentBatches).toBe(0);
    expect(shared.sharedSubagentBatches).toBe(scenario.subagentBatches ?? 0);
    expect(current.kernelRounds).toBe(0);
    expect(shared.kernelRounds).toBe(0);
    // Each round also runs on the event-bus kernel, which must send and
    // record what the shared loop does.
    // 各ラウンドはイベントバス・カーネル上でも実行され、共有ループと同じものを送信・記録しなければならない。
    expect(kernel.kernelRounds).toBe(scenario.rounds);
    expect(kernel.sharedRounds).toBe(shared.sharedRounds);
    expect(kernel.sharedBatches).toBe(shared.sharedBatches);
    expect(kernel.requests).toEqual(shared.requests);
    expect(kernel.sideRequests).toEqual(shared.sideRequests);
    expect(kernel.records).toEqual(shared.records);
    for (const run of [current, shared, kernel]) {
      expect(run.requests).toHaveLength(scenario.requests);
      if (scenario.sideRequests !== undefined)
        expect(run.sideRequests).toHaveLength(scenario.sideRequests);
      if (scenario.shows) expect(run.screen).toContain(scenario.shows);
      else expect(run.records.length).toBeGreaterThan(0);
      if (scenario.recorded)
        expect(JSON.stringify(run.records)).toContain(scenario.recorded);
      if (scenario.sent)
        expect(JSON.stringify(run.requests)).toContain(scenario.sent);
    }
    // 【補足】OpenTUI の意図的な差分があるシナリオは、shared だけがその文言を送ることを確認して終える。
    if (renderer === 'opentui' && scenario.openTuiSends) {
      expect(JSON.stringify(shared.requests)).toContain(scenario.openTuiSends);
      expect(JSON.stringify(current.requests)).not.toContain(
        scenario.openTuiSends,
      );
      return;
    }
    expect(shared.requests).toEqual(current.requests);
    expect(shared.sideRequests).toEqual(current.sideRequests);
    expect(shared.records).toEqual(current.records);
  });
});
