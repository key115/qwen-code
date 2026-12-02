import { isTodoWriteToolName } from '../../utils/todos';
import type { ACPToolCall, Message } from '../../adapters/types';
import type { ManagedAgentSessionEvent } from './managed-agent-provider';
import type { ManagedToolResult } from './managed-tool-result-types';

// 【補足】このファイルの役割: Managed セッションのイベント列（サーバーから SSE/トランスクリプト
// ページで届く ManagedAgentSessionEvent[]）を、チャット画面の MessageList が描画できる
// Message[]（ユーザー発言・アシスタント応答・思考・ツール呼び出しグループ・エラー）へ変換（射影）する。
// 主な公開関数:
// - mergeManagedEvents: 既存イベント配列と新着イベントを id 順・重複なしで結合する
//   （use-managed-session.ts から呼ばれる）
// - managedEventsToMessages: イベント列を一括でメッセージ配列に変換する
// - createManagedMessageProjector: 前回の結果を覚えて「追記分だけ」を差分処理する変換関数を作る
//   （ManagedSessionsPage.tsx、use-managed-chat-controller.ts、ManagedChildSessionView.tsx から呼ばれる）
// ストリーミング中は毎秒多数のイベントが届くため、毎回全件を再変換しないよう
// 「エポック（epoch）」という仕組みで追記の連続性を判定し、差分適用で高速化している。

// 【補足】エポックは中身を持たない空オブジェクトで、オブジェクトの同一性（参照の一致）だけを使う。
type ManagedEventEpoch = object;

// The token identifies an append chain without retaining any predecessor
// array. WeakMap entries disappear with the arrays held by session state.
//
// 日本語
// このトークン（エポック）は、以前の配列を保持し続けることなく「追記の連鎖」を識別する。
// WeakMap のエントリーは、セッション状態が保持している配列がガベージコレクションされると一緒に消える。
// 【補足】WeakMap はキーへの弱参照を持つ Map（Java の WeakHashMap に近い）。
// 配列 → エポック の対応を持ち、mergeManagedEvents が「単純な追記」で作った新配列には
// 旧配列と同じエポックを引き継ぎ、並べ替えが発生した場合は新しいエポックを割り当てる。
const managedEventEpochs = new WeakMap<
  readonly ManagedAgentSessionEvent[],
  ManagedEventEpoch
>();

function newManagedEventEpoch(): ManagedEventEpoch {
  return {};
}

// 【補足】current に付いていたエポックを新しい配列へ引き継ぐ（旧配列からは削除して二重利用を防ぐ）。
// current にエポックが無ければ（初回やトランスクリプト読み込み直後など）新しく作る。
function carryManagedEventEpoch(
  current: readonly ManagedAgentSessionEvent[],
): ManagedEventEpoch {
  const epoch = managedEventEpochs.get(current);
  if (epoch !== undefined) {
    managedEventEpochs.delete(current);
    return epoch;
  }
  return newManagedEventEpoch();
}

// `current` must already be ascending and deduplicated by id (stream state
// and transcript pages are); the append path checks only that `incoming`
// extends it, so a disordered first argument stays disordered.
//
// 日本語
// `current` はすでに id の昇順かつ id で重複排除済みでなければならない（ストリーム状態や
// トランスクリプトのページはそうなっている）。追記経路では `incoming` が current を延長しているかだけを
// 確認するため、第 1 引数が乱れた順序なら結果も乱れたままになる。
// 【補足】処理の流れ:
// 1) incoming が空 → current のコピーを返す（エポック引き継ぎ）
// 2) incoming が厳密昇順で、かつ current の末尾 id より大きい → 単純連結（高速経路、エポック引き継ぎ）
// 3) それ以外 → Map で重複排除して id 順にソート（新エポック。プロジェクターは全件再計算になる）
// itemPages が true の場合は「id + itemId」を重複判定キーとし、同じ id 内は itemId の
// UTF-8 バイト順で並べる（アイテム単位のページ読み込みで同一イベント id が複数行に分かれるため）。
export function mergeManagedEvents(
  current: readonly ManagedAgentSessionEvent[],
  incoming: readonly ManagedAgentSessionEvent[],
  itemPages = false,
): ManagedAgentSessionEvent[] {
  // An empty input cannot ride the ascending check: strictlyAscendingIds
  // loops from index 1, and the fast path dereferences incoming[0].
  // 空の入力は昇順チェックに乗せられない: strictlyAscendingIds は index 1 からループし、
  // 高速経路は incoming[0] を参照するため。
  if (incoming.length === 0) {
    const merged = [...current];
    managedEventEpochs.set(merged, carryManagedEventEpoch(current));
    return merged;
  }
  if (
    strictlyAscendingIds(incoming) &&
    (current.length === 0 || current[current.length - 1]!.id < incoming[0]!.id)
  ) {
    const merged = [...current, ...incoming];
    managedEventEpochs.set(merged, carryManagedEventEpoch(current));
    return merged;
  }
  const encoder = itemPages ? new TextEncoder() : undefined;
  const merged = [
    ...new Map(
      [...current, ...incoming].map((event) => [
        itemPages
          ? `${event.id}:${String(record(event.data)['itemId'] ?? '')}`
          : event.id,
        event,
      ]),
    ).values(),
  ].sort((a, b) => {
    const sequence = a.id - b.id;
    if (sequence || !encoder) return sequence;
    // SQL orders opaque identities by UTF-8 bytes, rather than locale.
    // SQL（サーバー側 DB）は不透明な識別子をロケールではなく UTF-8 バイト列で並べるため、それに合わせる。
    // 【補足】localeCompare を使うとサーバーと順序が食い違うので、バイト単位で手動比較している。
    const left = encoder.encode(String(record(a.data)['itemId'] ?? ''));
    const right = encoder.encode(String(record(b.data)['itemId'] ?? ''));
    for (let index = 0; index < Math.min(left.length, right.length); index++) {
      const difference = left[index]! - right[index]!;
      if (difference) return difference;
    }
    return left.length - right.length;
  });
  managedEventEpochs.set(merged, newManagedEventEpoch());
  return merged;
}

function strictlyAscendingIds(
  events: readonly ManagedAgentSessionEvent[],
): boolean {
  for (let index = 1; index < events.length; index++)
    if (events[index - 1]!.id >= events[index]!.id) return false;
  return true;
}

// 【補足】unknown 型の値を安全に「オブジェクト（辞書）」として扱うためのヘルパー。
// 配列・null・プリミティブなら空オブジェクトを返すので、後続で `record(x)['key']` と書いても例外にならない。
// イベントの data はサーバー由来で型が保証されないため、このファイル全体で多用される。
function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

// 【補足】TodoWrite ツール（ToDo リスト更新）のイベントに含まれる todoSnapshot（JSON 文字列）を
// パースし、`{ todos: [...] }` 形式の構造化出力にする。不正な JSON なら undefined。
function structuredToolOutput(
  data: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const snapshot = data['todoSnapshot'];
  if (typeof snapshot !== 'string') return undefined;
  try {
    const todos: unknown = JSON.parse(snapshot);
    return Array.isArray(todos) ? { todos } : undefined;
  } catch {
    return undefined;
  }
}

function hasTodoSnapshot(value: unknown): boolean {
  return Array.isArray(record(value)['todos']);
}

// Only these Turn-bearing types may settle a Turn boundary. Control-plane
// re-broadcasts (runtime_*, stream_gap, cancelling) must never settle: a
// stale-Turn runtime_failed landing mid-stream would otherwise split one
// answer into two bubbles, the first frozen mid-stream.
//
// 日本語
// ターン（Turn）境界を確定（settle）させてよいのは、ターンを伴うこれらの種別だけ。
// 制御プレーンの再ブロードキャスト（runtime_*、stream_gap、cancelling）は決して境界を確定させてはならない:
// もし古いターンの runtime_failed がストリーム途中に届いて確定させてしまうと、1 つの回答が
// 2 つの吹き出しに分割され、1 つ目がストリーム途中のまま固まってしまう。
const BOUNDARY_SETTLE_TYPES = new Set([
  'accepted',
  'assistant_delta',
  'assistant_thought',
  'agent_started',
  'tool_requested',
  'tool_started',
  'tool_completed',
  'tool_result_updated',
  'completed',
  'failed',
  'cancelled',
]);

// 【補足】イベント → メッセージ変換の途中状態。createManagedMessageProjector で保持され、
// 新着イベントだけを appendManagedEvents に渡して差分更新するために使う。
// - messages: 構築中のメッセージ配列（オブジェクトを直接書き換えて更新する）
// - tools: `${turnId}:${itemId}` → ツール呼び出し情報。同じツールの後続イベントを同じ表示に集約する
// - textMessage: 現在ストリーミング中のアシスタント/思考メッセージ（続きの delta を連結する先）
// - currentTurnId: 現在処理中のターン ID
interface ManagedMessageProjectionState {
  messages: Message[];
  tools: Map<string, ACPToolCall>;
  // Tools the non-fatal runtime_failed diagnostic failed, keyed to their
  // Turn, so a later same-Turn cancellation can re-mark them: their status
  // has already flipped to failed by then, which the terminal-event loop
  // alone skips. An authoritative result or completion retires the booking.
  // 致命的でない runtime_failed 診断によって失敗扱いにしたツールを、そのターン ID と対応付けて記録する。
  // 後で同じターンのキャンセルが届いたときに再マーク（wasCancelled 等）できるようにするため:
  // その時点ではステータスがすでに failed に変わっており、終端イベントのループだけでは処理対象から外れてしまう。
  // 確定的な結果（result）や完了イベントが届いたら、この記録（booking）は解除される。
  runtimeFailed: Map<ACPToolCall, string>;
  textMessage: Extract<Message, { role: 'assistant' | 'thinking' }> | undefined;
  currentTurnId?: string;
}

function createManagedMessageProjectionState(): ManagedMessageProjectionState {
  return {
    messages: [],
    tools: new Map(),
    runtimeFailed: new Map(),
    textMessage: undefined,
    currentTurnId: undefined,
  };
}

// 【補足】イベント列を順に処理して state を更新する中核関数（状態機械）。
// 主なイベント種別ごとの処理:
// - accepted: ユーザー発言（テキスト・画像・添付ファイル）を user メッセージとして追加
// - assistant_delta / assistant_thought: ストリーミング中のテキストを assistant / thinking メッセージに連結
// - tool_requested / tool_started / tool_completed / tool_result_updated: ツール呼び出しの状態を更新
// - completed / failed / cancelled / （現在ターンの）runtime_failed: ターンを終了させ、未完了ツールを失敗にする
// truncatedLabel は「出力が切り詰められた」ことを示す多言語ラベル（呼び出し元が i18n から渡す）。
function appendManagedEvents(
  state: ManagedMessageProjectionState,
  events: readonly ManagedAgentSessionEvent[],
  truncatedLabel: string,
): void {
  const { messages, tools, runtimeFailed } = state;
  let { textMessage, currentTurnId } = state;
  // 【補足】stopStreaming: 全テキストメッセージのスピナー（isStreaming）を止めるだけ。
  // settle: それに加えて textMessage を手放し、次の delta が新しい吹き出しになるようにする。
  const stopStreaming = () => {
    for (const message of messages) {
      if (message.role === 'assistant' || message.role === 'thinking') {
        message.isStreaming = false;
      }
    }
  };
  const settle = () => {
    stopStreaming();
    textMessage = undefined;
  };
  for (const event of events) {
    // Approval updates carry no Turn and render outside the transcript, so
    // they must not settle or split the Turn being streamed.
    // 承認（approval）の更新はターンを持たずトランスクリプトの外に描画されるため、
    // ストリーミング中のターンを確定させたり分割したりしてはならない。
    if (event.type === 'action_updated' || event.type === 'context_changed')
      continue;
    if (
      BOUNDARY_SETTLE_TYPES.has(event.type) &&
      event.type !== 'tool_result_updated' &&
      event.turnId !== currentTurnId
    ) {
      settle();
      currentTurnId = event.turnId;
    }
    // 【補足】ターン ID が変わったら前のターンを確定させる（tool_result_updated は過去ターンの
    // ツール結果を後から更新することがあるので、ターン切り替えの合図としては扱わない）。
    const data = record(event.data);
    // 【補足】メッセージ ID は「セッション:ターン:イベント id」。後段で同じターンの最後のメッセージを
    // 前方一致（startsWith）で探すのにもこの形式を利用する。
    const id = `managed:${event.sessionId}:${event.turnId}:${event.id}`;
    if (event.type === 'accepted') {
      const prompt = Array.isArray(data['prompt']) ? data['prompt'] : [];
      const images = prompt.flatMap((value: unknown) => {
        const block = record(value);
        return block['type'] === 'image' &&
          typeof block['data'] === 'string' &&
          typeof block['mimeType'] === 'string'
          ? [{ data: block['data'], mimeType: block['mimeType'] }]
          : [];
      });
      // 【補足】添付ファイルは `managed-input:///<URL エンコードされたファイル名>` という URI の
      // resource ブロックとして届く。名前のデコードに失敗した（不正なエンコード）ものは無視する。
      // flatMap で「該当すれば 1 要素の配列、しなければ空配列」を返すことで filter + map を一度に行っている。
      const files = prompt.flatMap((value: unknown) => {
        const block = record(value);
        const resource = record(block['resource']);
        if (
          block['type'] !== 'resource' ||
          typeof resource['uri'] !== 'string' ||
          !resource['uri'].startsWith('managed-input:///') ||
          typeof resource['text'] !== 'string' ||
          typeof resource['mimeType'] !== 'string'
        )
          return [];
        try {
          return [
            {
              name: decodeURIComponent(
                resource['uri'].slice('managed-input:///'.length),
              ),
              text: resource['text'],
              mimeType: resource['mimeType'],
            },
          ];
        } catch {
          return [];
        }
      });
      messages.push({
        id,
        role: 'user',
        content: prompt
          .map((block: unknown) => record(block)['text'])
          .filter((text): text is string => typeof text === 'string')
          .join('\n'),
        timestamp: event.at,
        ...(images.length ? { images } : {}),
        ...(files.length ? { files } : {}),
      });
      settle();
    } else if (
      event.type === 'assistant_delta' ||
      event.type === 'assistant_thought'
    ) {
      const role = event.type === 'assistant_delta' ? 'assistant' : 'thinking';
      const text = typeof data['text'] === 'string' ? data['text'] : '';
      if (!textMessage || textMessage.role !== role) {
        if (textMessage) textMessage.isStreaming = false;
        const message: Extract<Message, { role: 'assistant' | 'thinking' }> = {
          id,
          role,
          content: '',
          isStreaming: true,
          timestamp: event.at,
        };
        messages.push(message);
        textMessage = message;
      }
      if (textMessage) {
        textMessage.content += text;
        // A runtime_failed only stopped the spinner: a Turn that keeps
        // streaming after it must show as live again.
        // runtime_failed はスピナーを止めただけなので、その後もストリーミングを続けるターンは
        // 再び「ライブ中」として表示しなければならない。
        textMessage.isStreaming = true;
      }
    } else if (event.type === 'agent_started') {
      settle();
    } else if (
      event.type === 'tool_requested' ||
      event.type === 'tool_started' ||
      event.type === 'tool_completed' ||
      event.type === 'tool_result_updated'
    ) {
      if (event.type !== 'tool_result_updated') settle();
      const callId = data['toolCallId'];
      const itemId = data['itemId'];
      if (typeof itemId !== 'string' || !itemId) continue;
      // 【補足】ツールは「ターン ID + アイテム ID」で識別する。初出なら tool_group メッセージを新規作成する。
      // tool_result_updated で初めて現れた（＝過去ターンの結果が後から届いた）場合は、末尾ではなく
      // 同じターンの最後のメッセージの直後に挿入して、時系列の表示位置を保つ。
      const key = `${event.turnId}:${itemId}`;
      let tool = tools.get(key);
      const result = readResult(data['result'], event);
      if (!tool) {
        if (event.turnId === currentTurnId) settle();
        tool = {
          callId: key,
          toolName:
            typeof data['toolName'] === 'string'
              ? data['toolName']
              : result
                ? 'run_shell_command'
                : itemId,
          status: 'pending',
        };
        const message: Message = {
          id,
          role: 'tool_group',
          tools: [tool],
          timestamp: event.at,
        };
        let previous = -1;
        if (event.type === 'tool_result_updated') {
          for (let index = messages.length - 1; index >= 0; index--) {
            if (
              messages[index].id.startsWith(
                `managed:${event.sessionId}:${event.turnId}:`,
              )
            ) {
              previous = index;
              break;
            }
          }
        }
        if (previous >= 0) messages.splice(previous + 1, 0, message);
        else messages.push(message);
      }
      tools.set(key, tool);
      if (typeof callId === 'string') tool.toolCallId = callId;
      // 【補足】TodoWrite ツールについては sourceSequence（リビジョン）が古いイベントを無視し、
      // 新しい ToDo 状態が古いもので上書きされないようにする。
      if (Number.isSafeInteger(data['sourceSequence'])) {
        const revision = Number(data['sourceSequence']);
        if (
          isTodoWriteToolName(tool.toolName) &&
          tool.toolDetailsRevision !== undefined &&
          revision <= tool.toolDetailsRevision
        )
          continue;
        tool.toolDetailsRevision = revision;
      }
      if (typeof data['toolName'] === 'string')
        tool.toolName = data['toolName'];
      // The Harness titles each call itself; the approval card shows it as
      // the description, so keep it instead of dropping it on the floor.
      // ハーネス（Harness: エージェント実行環境）は呼び出しごとに独自のタイトルを付け、承認カードは
      // それを説明文として表示するため、捨てずに保持する。
      if (typeof data['title'] === 'string') tool.title = data['title'];
      // 【補足】ツール入力（引数）。文字列で切り詰められていれば末尾に切り詰めラベルを付ける。
      // オブジェクトでない入力（文字列など）は `{ input }` に包んで args として表示できるようにする。
      if (data['input'] !== undefined) {
        const input =
          typeof data['input'] === 'string' && data['truncated'] === true
            ? `${data['input']}\n${truncatedLabel}`
            : data['input'];
        tool.args = record(input);
        if (Object.keys(tool.args).length === 0) tool.args = { input };
      }
      const structuredOutput = isTodoWriteToolName(tool.toolName)
        ? structuredToolOutput(data)
        : undefined;
      // 【補足】サーバーが確定させたツール結果（ManagedToolResult）がある場合はそれを最優先する。
      // projection_revision が同じか古い結果は無視（イベントの再送・順序入れ替わり対策）。
      if (result) {
        if (
          tool.toolResult &&
          result.projection_revision <= tool.toolResult.projection_revision
        )
          continue;
        tool.toolResult = result;
        tool.status =
          result.execution_status === 'success' ? 'completed' : 'failed';
        tool.wasCancelled = result.execution_status === 'cancelled';
        if (
          typeof result.preview?.text === 'string' &&
          tool.rawOutput === undefined
        ) {
          tool.rawOutput =
            result.preview.text +
            (result.preview.truncated === true ? `\n${truncatedLabel}` : '');
        }
        // An authoritative result stays authoritative: it supersedes the
        // diagnostic floor, and the booking retires so a later terminal
        // event can neither move the end nor re-mark the tool.
        // 確定的な結果は確定的なままである: 診断による暫定的な終了時刻（floor）を上書きし、
        // booking を解除するので、後で届く終端イベントが終了時刻を動かしたりツールを再マークしたりできない。
        // 【補足】`??=` は左辺が null/undefined のときだけ代入する演算子（既に終了時刻があれば保持）。
        if (runtimeFailed.has(tool)) tool.endTime = event.at;
        else tool.endTime ??= event.at;
        runtimeFailed.delete(tool);
      }
      // 【補足】確定結果を持つツールは、tool_completed の出力テキストで rawOutput を補完するだけにして
      // ステータスは変えない（continue で以降の暫定ステータス更新をスキップ）。
      // 切り詰められた出力は既存より長い場合のみ採用する。
      if (tool.toolResult) {
        if (
          event.type === 'tool_completed' &&
          typeof data['output'] === 'string'
        ) {
          const output =
            data['output'] +
            (data['truncated'] === true ? `\n${truncatedLabel}` : '');
          if (
            !hasTodoSnapshot(tool.rawOutput) &&
            (data['truncated'] !== true ||
              typeof tool.rawOutput !== 'string' ||
              output.length > tool.rawOutput.length)
          ) {
            tool.rawOutput = output;
          }
        }
        if (structuredOutput !== undefined) tool.rawOutput = structuredOutput;
        continue;
      }
      if (event.type === 'tool_started') {
        tool.status = 'in_progress';
        tool.startTime ??= event.at;
        // A resumed tool outgrows the diagnostic's floor: the end is open
        // again, while the booking survives so the Turn's terminal event
        // can still re-stamp it.
        // 再開されたツールは診断による終了時刻の下限を超えて動き続ける: 終了時刻を再び未定に戻すが、
        // booking は残すので、ターンの終端イベントが改めて終了時刻を刻印できる。
        if (runtimeFailed.has(tool)) tool.endTime = undefined;
      }
      if (event.type === 'tool_completed') {
        tool.status = data['failed'] === true ? 'failed' : 'completed';
        tool.wasCancelled = data['cancelled'] === true;
        tool.endTime = event.at;
        runtimeFailed.delete(tool);
        if (
          typeof data['output'] === 'string' &&
          !hasTodoSnapshot(tool.rawOutput)
        ) {
          tool.rawOutput =
            data['output'] +
            (data['truncated'] === true ? `\n${truncatedLabel}` : '');
        }
        if (structuredOutput !== undefined) tool.rawOutput = structuredOutput;
      }
    } else if (
      event.type === 'completed' ||
      event.type === 'failed' ||
      event.type === 'cancelled' ||
      // A runtime failure belongs to exactly one Turn: only for the Turn
      // being streamed does it settle — otherwise the tail and pending
      // tools render forever, while a stale-Turn failure must not disturb
      // the live one.
      // ランタイム障害はちょうど 1 つのターンに属する: ストリーミング中のターンに対してのみ確定処理を行う。
      // そうしないと末尾の表示や保留中ツールが永遠に描画され続ける一方、古いターンの障害が
      // ライブ中のターンを乱してはならないからである。
      (event.type === 'runtime_failed' && event.turnId === currentTurnId)
    ) {
      if (event.type === 'completed' && textMessage?.role === 'assistant') {
        // Snapshot text parts share the Item's creation time; the shared
        // transcript measures a settled Turn through its final assistant.
        // スナップショットのテキスト部分はアイテムの作成時刻を共有している。共有トランスクリプトは
        // 確定したターンの所要時間を最後の assistant メッセージで測るため、完了時刻で更新する。
        textMessage.timestamp = event.at;
      }
      // environment.failed is a non-fatal diagnostic and the Turn keeps
      // streaming: dropping the continuation handle would split one answer
      // into two bubbles, so only stop the spinner (and fail pending tools).
      // environment.failed（runtime_failed）は致命的でない診断で、ターンはストリーミングを続ける:
      // 継続先（textMessage）を手放すと 1 つの回答が 2 つの吹き出しに分かれてしまうので、
      // スピナーを止める（と保留中ツールを失敗にする）だけにする。
      if (event.type === 'runtime_failed') stopStreaming();
      else settle();
      for (const tool of tools.values()) {
        if (
          event.type !== 'runtime_failed' &&
          runtimeFailed.get(tool) === event.turnId
        ) {
          if (event.type === 'cancelled' && tool.status === 'failed')
            tool.wasCancelled = true;
          // The Turn's terminal event ends a diagnostic-failed tool; a
          // result-supplied end cannot occur here because the result and
          // completion paths retire the booking when they land.
          // ターンの終端イベントは、診断によって失敗扱いになったツールを終了させる。結果や完了の経路は
          // 届いた時点で booking を解除するため、ここで結果由来の終了時刻を扱うケースは起こらない。
          tool.endTime = event.at;
        }
        if (tool.status === 'pending' || tool.status === 'in_progress') {
          tool.status = 'failed';
          // The diagnostic's Turn may still run the tool to completion:
          // the diagnostic only floors the end, which a result, a
          // completion or the Turn's terminal event otherwise moves.
          // 診断が出たターンでも、ツールが最後まで実行される可能性はある: 診断は終了時刻の下限を
          // 設定するだけで、それ以外は結果・完了イベント・ターンの終端イベントが終了時刻を動かす。
          if (event.type === 'runtime_failed') {
            runtimeFailed.set(tool, event.turnId);
            tool.endTime = event.at;
          } else {
            tool.wasCancelled = event.type === 'cancelled';
            tool.endTime = event.at;
          }
        }
      }
      if (event.type === 'failed' && typeof data['message'] === 'string') {
        messages.push({
          id,
          role: 'system',
          variant: 'error',
          content: data['message'],
          timestamp: event.at,
        });
      }
    }
  }
  state.textMessage = textMessage;
  state.currentTurnId = currentTurnId;
}

// 【補足】state.messages は内部で直接書き換える（ミュータブル）ため、React に渡す前に
// メッセージとツールを浅くコピーする。React は参照が変わったかで再描画を判断するので、
// 同じオブジェクトを書き換えて渡すと変更が画面に反映されない恐れがある。
function snapshotManagedMessages(messages: readonly Message[]): Message[] {
  return messages.map((message) =>
    message.role === 'tool_group'
      ? { ...message, tools: message.tools.map((tool) => ({ ...tool })) }
      : { ...message },
  );
}

// 【補足】イベント列全体を毎回最初から変換する単純版（状態を持たない）。
export function managedEventsToMessages(
  events: readonly ManagedAgentSessionEvent[],
  truncatedLabel: string,
): Message[] {
  const state = createManagedMessageProjectionState();
  appendManagedEvents(state, events, truncatedLabel);
  return snapshotManagedMessages(state.messages);
}

// 【補足】差分処理つきの変換関数を生成する（クロージャで前回の状態を保持する）。
// 次の条件をすべて満たすときだけ「新着分だけ追記」し、それ以外は全件を作り直す:
// - 前回の状態がある
// - 渡された events 配列のエポックが前回と同じ（＝mergeManagedEvents の単純追記で作られた配列）
// - 配列長が前回処理した長さ以上
// - 切り詰めラベル（言語）が前回と同じ
// 追記対象が無ければ前回のスナップショットをそのまま返し、不要な再描画を避ける。
// 【補足】`state!` の `!` は非 null アサーション（non-null assertion）。canAppend の判定で
// state が undefined でないことは保証済みだと TypeScript に伝えている。
export function createManagedMessageProjector(): (
  events: readonly ManagedAgentSessionEvent[],
  truncatedLabel: string,
) => Message[] {
  let epoch: ManagedEventEpoch | undefined;
  let processedLength = 0;
  let label: string | undefined;
  let state: ManagedMessageProjectionState | undefined;
  let snapshot: Message[] = [];

  return (events, truncatedLabel) => {
    const nextEpoch = managedEventEpochs.get(events);
    const canAppend =
      state !== undefined &&
      nextEpoch !== undefined &&
      nextEpoch === epoch &&
      events.length >= processedLength &&
      truncatedLabel === label;
    if (!canAppend) {
      state = createManagedMessageProjectionState();
      appendManagedEvents(state, events, truncatedLabel);
      epoch = nextEpoch;
      processedLength = events.length;
      label = truncatedLabel;
      snapshot = snapshotManagedMessages(state.messages);
    } else if (events.length > processedLength) {
      appendManagedEvents(
        state!,
        events.slice(processedLength),
        truncatedLabel,
      );
      processedLength = events.length;
      snapshot = snapshotManagedMessages(state!.messages);
    }
    return snapshot;
  };
}

// 【補足】イベント data 内の result が、このイベント（同じセッション・ターン・アイテム）に属する
// 妥当な ManagedToolResult かを実行時に検証する（型ガードに相当する手書きのバリデーション）。
// 不正・不一致なら undefined を返し、結果として扱わない。最後の `as ManagedToolResult` は
// 検証済みであることを前提にした型アサーション。
function readResult(
  value: unknown,
  event: ManagedAgentSessionEvent,
): ManagedToolResult | undefined {
  const result = record(value);
  if (
    typeof result['id'] !== 'string' ||
    result['id'].length === 0 ||
    result['session_id'] !== event.sessionId ||
    result['turn_id'] !== event.turnId ||
    typeof result['item_id'] !== 'string' ||
    result['item_id'].length === 0 ||
    result['item_id'] !== record(event.data)['itemId'] ||
    !Number.isSafeInteger(result['projection_revision']) ||
    Number(result['projection_revision']) < 1 ||
    typeof result['execution_status'] !== 'string' ||
    !['success', 'error', 'cancelled', 'not_started'].includes(
      result['execution_status'],
    ) ||
    typeof result['delivery_status'] !== 'string' ||
    !['pending', 'committed', 'blocked'].includes(result['delivery_status']) ||
    !Array.isArray(result['artifacts'])
  )
    return undefined;
  return value as ManagedToolResult;
}
