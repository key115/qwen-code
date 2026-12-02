/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: OpenAI Responses API へ「過去ターンの推論（reasoning）アイテム」を
// 再送（replay）した際、エンドポイントが 400 で拒否したケースを判定し、リトライ用に入力を
// 安全に書き換える（ダウングレードする）純粋関数群。
// - parseReasoningIdRejection / isEncryptedReasoningRejection: エラーボディを厳密に解析し、
//   「reasoning の id が長すぎる」「暗号化 reasoning が無効」という拒否かどうかを判定する。
// - downgradeRejectedReasoningItems / downgradeEncryptedReasoningItems: 拒否された reasoning を
//   要約テキストの assistant メッセージに置き換え、対になる tool call とその出力も一緒に除去する。
// 主な呼び出し元: ./responses-pipeline.ts（connect() のエラー処理と buildReasoningReplayRetry()）、
// followingCallGroup は ./responses-converter.ts からも使われる。
// 設計方針は一貫して「フェイルクローズ（fail-closed）」: 少しでも曖昧なら undefined/false を返し、
// 元のエラーをそのまま表面化させる（推測で履歴を書き換えない）。
import type {
  ResponsesApiFunctionCallItem,
  ResponsesApiInputItem,
  ResponsesApiReasoningItem,
} from './types.js';
import { createDebugLogger } from '../../utils/debugLogger.js';

const debugLogger = createDebugLogger('RESPONSES_REASONING_REJECTION');

const TOOL_MEDIA_CAPTION = '(attached media from previous tool call)';

/**
 * True for the user message the converter flushes after a turn's tool outputs
 * to carry tool-returned media: a content array whose first part is the
 * caption. Detected positionally, the same way the converter emits it.
 *
 * 日本語
 * コンバーター（responses-converter.ts）が、あるターンのツール出力の後に、ツールが返した
 * メディア（画像など）を運ぶために追加する user メッセージであれば true を返す。
 * 判定条件は「content 配列の先頭パートがキャプション文字列であること」。コンバーターが
 * 出力するのと同じく、位置（先頭要素）で検出する。
 */
function isToolMediaFollowUp(item: ResponsesApiInputItem | undefined): boolean {
  if (
    typeof item !== 'object' ||
    item === null ||
    !('type' in item) ||
    item.type !== 'message' ||
    !('role' in item) ||
    item.role !== 'user'
  ) {
    return false;
  }
  const content = (item as { content?: unknown }).content;
  if (!Array.isArray(content) || content.length === 0) return false;
  const first = content[0] as { type?: unknown; text?: unknown };
  return first?.type === 'input_text' && first?.text === TOOL_MEDIA_CAPTION;
}

/**
 * The call group immediately following `index`: the maximal run of
 * `function_call` / `custom_tool_call` items, each with its type so callers
 * can match the right output type. The endpoint pairs a replayed reasoning
 * item with the call group that follows it, so the reasoning and that run
 * stand or fall as one unit (#11665).
 *
 * 日本語
 * `index` の直後に続く「呼び出しグループ（call group）」を返す。すなわち `function_call` /
 * `custom_tool_call` アイテムが途切れずに続く最大の連なりで、呼び出し側が対応する出力の型
 * （`*_output`）を照合できるよう、各要素に型も付けて返す。エンドポイントは再送された
 * reasoning アイテムを直後の呼び出しグループと対にして扱うため、reasoning とそのグループは
 * 一体として残すか、一体として除去するかのどちらかになる（#11665）。
 * 【補足】例: [reasoning, function_call(A), function_call(B), function_call_output(A), ...] で
 * index=0 なら [{A}, {B}] を返す（出力アイテムに当たった時点で打ち切り）。
 */
export function followingCallGroup(
  items: ResponsesApiInputItem[],
  index: number,
): Array<{ type: 'function_call' | 'custom_tool_call'; callId: string }> {
  const calls: Array<{
    type: 'function_call' | 'custom_tool_call';
    callId: string;
  }> = [];
  for (let i = index + 1; i < items.length; i++) {
    const item = items[i];
    if (
      typeof item !== 'object' ||
      item === null ||
      (item.type !== 'function_call' && item.type !== 'custom_tool_call')
    ) {
      break;
    }
    calls.push({
      type: item.type,
      callId: (item as ResponsesApiFunctionCallItem).call_id,
    });
  }
  return calls;
}

/**
 * A 400 in which the endpoint named one replayed `input[N].id` as being over
 * its own maximum id length. `maxLength` is `null` unless the SAME message
 * unambiguously associates a maximum with that parameter.
 *
 * 日本語
 * エンドポイントが、再送された `input[N].id` の 1 つを「自身の最大 id 長を超えている」と
 * 名指しした 400 エラーを表す。`maxLength` は、同じメッセージ内でその最大値が当該パラメーターに
 * 曖昧さなく結び付いている場合を除き `null` になる。
 * 【補足】readonly は Java の final フィールドに近い（再代入不可）。`number | null` はユニオン型。
 */
export interface ReasoningIdRejection {
  readonly namedIndex: number;
  readonly maxLength: number | null;
}

// 【補足】OpenAI がこの拒否で返すエラーコードと、param（例: "input[3].id"）・メッセージ内の
// 参照・"maximum length 64" のような最大値表記を検出するための正規表現。
const REJECTION_CODE = 'string_above_max_length';
const PARAM_PATTERN = /^input\[(\d+)\]\.id$/;
const PARAM_REFERENCE_PATTERN = /input\[\d+\]\.id/g;
const MAXIMUM_LENGTH_PATTERN = /maximum length \d+/gi;

// The escapes the JSON grammar defines, mapped to what they denote. Anything
// else after a backslash makes the body invalid JSON, and a body we cannot
// read exactly is a body we refuse to act on.
//
// 日本語
// JSON の文法が定義するエスケープと、それが表す文字の対応表。バックスラッシュの後にこれ以外が
// 来ればボディは不正な JSON であり、正確に読めないボディに基づいて動くことはしない。
const SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  '"': '"',
  '\\': '\\',
  '/': '/',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
};

// The only raw control characters a proxy is known to splice into the message
// it quotes. Every other character below U+0020 makes the body invalid JSON
// for a reason we have no account of, so it fails closed.
//
// 日本語
// プロキシが引用メッセージに生のまま挿入してしまうことが知られている制御文字はこの 3 つだけ。
// U+0020 未満のそれ以外の文字は、原因の説明がつかない理由でボディを不正な JSON にしているため、
// フェイルクローズ（判定不能として扱う）とする。
const REPAIRABLE_CONTROLS: ReadonlySet<string> = new Set(['\n', '\t', '\r']);

// Work bounds. A gateway can echo an entire request back inside its error
// body, so both the text scanned and the number of objects considered are
// capped; exceeding either bound rejects the classification rather than
// truncating it into a guess.
//
// 日本語
// 処理量の上限。ゲートウェイはリクエスト全体をエラーボディ内にエコーバックすることがあるため、
// 走査する文字数と検討するオブジェクト数の両方に上限を設ける。どちらかを超えた場合は、
// 切り詰めて推測するのではなく、分類そのものを拒否する。
const MAX_BODY_CHARS = 64_000;
const MAX_OBJECT_CANDIDATES = 32;

// 【補足】readEnvelope() の戻り値。value は JSON.parse 結果、objects は走査で数えた
// オブジェクト数（ネストした引用 JSON を読む際の残り予算計算に使う）。
interface Envelope {
  readonly value: unknown;
  readonly objects: number;
}

/**
 * Classify an error body as "the endpoint refused a replayed reasoning item
 * id". Total and fail-closed: every ambiguity returns `undefined`, which
 * leaves the caller with today's behavior (surface the original error).
 *
 * The outer evidence is the HTTP status: only an exact 400 is considered, so
 * a matching body under any other status is never acted on.
 *
 * The body must be ONE well-formed top-level object -- balanced, with only
 * JSON's own escapes, and nothing but whitespace after it -- and the verdict
 * is read from that object's own `error` member alone. Text the endpoint
 * merely quoted somewhere else (a `debug` field, an example, a request it
 * echoed back) is never evidence about the request we sent.
 *
 * `JSON.parse` cannot be used directly: proxies splice raw newlines, tabs and
 * carriage returns into the message they quote, which makes the whole body
 * invalid JSON. So the body is walked once to validate it, and exactly those
 * three characters -- and only inside the one `error.message` the repair is
 * about -- are re-escaped before the result is parsed strictly. A raw control
 * character anywhere else, or any other control character even there, is
 * damage we have no account of and fails closed.
 *
 * ONE level of nesting is supported, for the gateway that quotes the upstream
 * error JSON inside its own `error.message`, and only out of that recognized
 * member.
 *
 * 日本語
 * エラーボディを「エンドポイントが再送された reasoning アイテムの id を拒否した」ものとして
 * 分類する。全域関数（どんな入力でも例外を投げない）かつフェイルクローズであり、曖昧な場合は
 * すべて `undefined` を返す。その場合、呼び出し側は従来どおりの動作（元のエラーを表面化）になる。
 *
 * 外側の証拠は HTTP ステータス。厳密に 400 のときだけ検討し、他のステータスでは、ボディが
 * 一致しても決して動作しない。
 *
 * ボディはトップレベルの整形式オブジェクト「1 つ」でなければならない（括弧が釣り合い、JSON 自身の
 * エスケープのみを含み、後ろには空白しかない）。判定はそのオブジェクト自身の `error` メンバー
 * だけから読む。エンドポイントが別の場所（`debug` フィールド、例示、エコーバックしたリクエスト）
 * で単に引用しただけのテキストは、こちらが送ったリクエストについての証拠にはならない。
 *
 * `JSON.parse` を直接は使えない。プロキシは引用メッセージに生の改行・タブ・復帰（CR）を挿入し、
 * ボディ全体を不正な JSON にしてしまうためである。そこでボディを一度走査して検証し、修復対象である
 * 1 つの `error.message` の内側に限って、その 3 文字だけを再エスケープしてから厳格に parse する。
 * それ以外の場所にある生の制御文字や、そこにあっても他の制御文字は、説明のつかない破損として
 * フェイルクローズとする。
 *
 * ネストは 1 段階のみサポートする。これは、上流のエラー JSON を自身の `error.message` 内に
 * 引用するゲートウェイのためであり、その認識済みメンバーからのみ読み出す。
 * 【補足】呼び出し元: responses-pipeline.ts の connect() 内、HTTP エラー応答の処理。
 * 結果は ResponsesApiError.reasoningIdRejection に格納され、buildReasoningReplayRetry() が使う。
 */
export function parseReasoningIdRejection(
  status: number,
  responseBody: unknown,
): ReasoningIdRejection | undefined {
  if (status !== 400) return undefined;
  // `responseBody` is whatever the transport handed back. Exotic values --
  // a revoked proxy, an object whose getters throw -- can make even a type
  // check or a stringification throw, and a classifier that throws would turn
  // an ordinary 400 into a crash. Every such failure is just "not a body we
  // can read".
  //
  // 日本語
  // `responseBody` はトランスポートが返してきた任意の値。失効した Proxy オブジェクトや getter が
  // 例外を投げるオブジェクトといった特殊な値では、型チェックや文字列化ですら例外になり得る。
  // 例外を投げる分類器は、普通の 400 をクラッシュに変えてしまう。こうした失敗はすべて
  // 「読めるボディではない」として扱う。
  try {
    return classify(responseBody);
  } catch {
    return undefined;
  }
}

// 【補足】分類の本体。手順:
// 1. ボディを文字列化し、先頭空白を除いて '{' で始まるか確認（toEnvelopeText）
// 2. トップレベル 1 オブジェクトとして厳密に読む（error.message のみ制御文字修復可）
// 3. その `error` メンバーで直接判定し、駄目ならゲートウェイが message 内に引用した上流 JSON を判定
//    （`??` は左辺が null/undefined のときだけ右辺を評価する Null 合体演算子）
function classify(responseBody: unknown): ReasoningIdRejection | undefined {
  const text = toEnvelopeText(responseBody);
  if (text === undefined) return undefined;

  const envelope = readEnvelope(text, MAX_OBJECT_CANDIDATES, true);
  if (!envelope) return undefined;

  const error = readErrorMember(envelope.value);
  if (!error) return undefined;

  return (
    matchRejection(error) ??
    matchQuotedRejection(error, MAX_OBJECT_CANDIDATES - envelope.objects)
  );
}

/** The rejection declared directly by one coherent structured error object. （1 つの整合した構造化エラーオブジェクトが直接宣言している拒否を読み取る。code・param が一致しなければ undefined） */
function matchRejection(
  error: Record<string, unknown>,
): ReasoningIdRejection | undefined {
  if (error['code'] !== REJECTION_CODE) return undefined;
  const param = error['param'];
  if (typeof param !== 'string') return undefined;
  const named = PARAM_PATTERN.exec(param);
  if (!named) return undefined;
  const index = Number(named[1]);
  if (!Number.isSafeInteger(index) || index < 0) return undefined;
  const message = error['message'];
  return {
    namedIndex: index,
    maxLength: extractMaxLength(
      typeof message === 'string' ? message : undefined,
      param,
    ),
  };
}

/**
 * The rejection a gateway quoted inside its own `error.message`. Only that
 * one member is reopened, and only for a single object that runs to the end
 * of the message -- not for every brace the message happens to contain. The
 * quoted text is read strictly: the repair was already spent unwrapping the
 * outer message, and a second one would be a guess about a guess.
 *
 * 日本語
 * ゲートウェイが自身の `error.message` 内に引用した拒否を読み取る。再度開いて読むのはその
 * 1 メンバーだけで、しかもメッセージ末尾まで続く単一のオブジェクトの場合に限る（メッセージに
 * 含まれる波括弧すべてを試すわけではない）。引用テキストは厳格に読む。修復は外側メッセージの
 * 展開ですでに使っており、二度目の修復は「推測の上の推測」になってしまうため。
 */
function matchQuotedRejection(
  error: Record<string, unknown>,
  budget: number,
): ReasoningIdRejection | undefined {
  const message = error['message'];
  if (typeof message !== 'string') return undefined;
  const start = message.indexOf('{');
  if (start < 0) return undefined;
  const quoted = readEnvelope(message.slice(start), budget, false);
  if (!quoted) return undefined;
  const inner = readErrorMember(quoted.value);
  return inner ? matchRejection(inner) : undefined;
}

function readErrorMember(value: unknown): Record<string, unknown> | undefined {
  if (!isPlainObject(value)) return undefined;
  const error = value['error'];
  return isPlainObject(error) ? error : undefined;
}

// 【補足】`value is Record<...>` は型ガード（type predicate）。true を返すと呼び出し側の
// if ブロック内で value がその型に絞り込まれる（Java の instanceof 後の自動キャストに近い）。
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Replace the reasoning items the endpoint will refuse with the ordinary
 * assistant messages their summaries carry, preserving position. The endpoint
 * pairs a reasoning item with the function_call run that follows it, so a
 * removed or downgraded reasoning item takes its call group and the group's
 * outputs with it; every other item stays byte-exact and identical by
 * reference. Returns `items` itself when nothing is downgraded, so the caller
 * can detect a no-op by identity. Never mutates `items` or anything inside it.
 *
 * 日本語
 * エンドポイントに拒否される reasoning アイテムを、その要約（summary）が持つ通常の assistant
 * メッセージで置き換える（位置は維持）。エンドポイントは reasoning アイテムを直後の function_call
 * の連なりと対にするため、削除またはダウングレードされた reasoning は、その呼び出しグループと
 * グループの出力も道連れにする。それ以外のアイテムはバイト単位で同一・参照も同一のまま残す。
 * 何もダウングレードしなければ `items` そのものを返すので、呼び出し側は参照の同一性で
 * 「変更なし」を検出できる。`items` やその中身を書き換えることは決してない（イミュータブル）。
 * 【補足】処理は 2 パス構成:
 * 1. 左から右へ走査し、拒否対象の reasoning を要約メッセージに置換（要約が無ければ削除）、
 *    直後の call グループとその *_output、およびツールメディアの追従メッセージを除去する。
 * 2. 右から左へ走査し、1. の結果「直後の相方を失った（bare になった）」reasoning も同様に
 *    ダウングレードする。
 * 呼び出し元: responses-pipeline.ts の buildReasoningReplayRetry()（1 回だけリトライする）。
 */
export function downgradeRejectedReasoningItems(
  items: ResponsesApiInputItem[],
  rejection: ReasoningIdRejection,
): ResponsesApiInputItem[] {
  const named = items[rejection.namedIndex];
  // The endpoint named an item that is not a reasoning item in the body we
  // actually sent, so this rejection is about something else.
  // （エンドポイントが名指ししたアイテムが、実際に送ったボディでは reasoning アイテムではない。
  // つまりこの拒否は別の何かについてのものなので、何も変えない）
  if (!isReasoningItem(named)) return items;

  const { maxLength } = rejection;
  // A reported maximum the named id does not exceed contradicts the
  // rejection; do not rewrite history on it.
  // （報告された最大値を名指しの id が超えていないなら拒否内容と矛盾するので、それを根拠に
  // 履歴を書き換えない）
  if (maxLength !== null && named.id.length <= maxLength) return items;

  const rewritten: ResponsesApiInputItem[] = [];
  let changed = false;
  // call ids of calls removed together with their dropped or downgraded
  // reasoning; their outputs must follow or the retry leaves an orphan
  // output (#11665). Keys carry the output item type: `<type>_output:<id>`.
  //
  // 日本語
  // 削除・ダウングレードされた reasoning と一緒に除去した呼び出しの call id。その出力も
  // 除去しないと、リトライに孤立した出力（対応する call の無い output）が残ってしまう（#11665）。
  // キーには出力アイテムの型を含める: `<type>_output:<id>`。
  const droppedCallIds = new Set<string>();
  // Originals a unit drop actually removed: the rejected reasoning (when no
  // representation of it survives) and its calls. The bare-episode sweep
  // below reads only this set, not every removal — a sibling dropped for
  // carrying no summary leaves no pairing debt, because the endpoint pairs a
  // reasoning item with its call group, not with a neighbouring reasoning.
  //
  // 日本語
  // ユニット単位の削除で実際に取り除かれた元アイテム: 拒否された reasoning（その表現が何も
  // 残らない場合）とその呼び出し群。後段の「相方を失ったエピソード」の掃除はすべての削除ではなく
  // この集合だけを見る。要約を持たないために削除された隣の reasoning は対の負債を残さない。
  // エンドポイントが reasoning と対にするのは呼び出しグループであり、隣接する reasoning ではないため。
  // 【補足】droppedUnits はデバッグログ用のカウント、justDroppedUnit は「直前でユニットを
  // 削除したか」のフラグ（直後のツールメディア追従メッセージを除去するため）。
  const unitDroppedOriginals = new Set<ResponsesApiInputItem>();
  let droppedUnits = 0;
  let justDroppedUnit = false;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    // 【補足】除去済み call に対応する出力アイテムならスキップ（＝削除）する。
    if (
      typeof item === 'object' &&
      item !== null &&
      (item.type === 'function_call_output' ||
        item.type === 'custom_tool_call_output') &&
      'call_id' in item &&
      droppedCallIds.has(`${item.type}:${item.call_id}`)
    ) {
      changed = true;
      continue;
    }
    // A tool-media follow-up message captions media from a call the unit drop
    // just removed; keeping it would retry a user message advertising an
    // attachment whose tool call is nowhere in the request.
    // （ツールメディアの追従メッセージは、ユニット削除で直前に除去された呼び出しのメディアに
    // キャプションを付けている。残すと、ツール呼び出しがリクエストのどこにも無いのに添付を
    // 示す user メッセージをリトライで送ることになる）
    if (justDroppedUnit && isToolMediaFollowUp(item)) {
      changed = true;
      justDroppedUnit = false;
      continue;
    }
    justDroppedUnit = false;
    if (!isReasoningItem(item) || !exceedsMax(item, maxLength)) {
      rewritten.push(item);
      continue;
    }
    changed = true;
    const fallbackTexts = extractReasoningFallbackTexts(item);
    // The endpoint pairs the reasoning item with the call group that follows
    // it, so removing the reasoning removes the whole group and its outputs.
    // Keeping any member would retry into a call without its required
    // reasoning item, and every later send would repeat the failure (#11665).
    // （エンドポイントは reasoning を直後の呼び出しグループと対にするので、reasoning を除去すると
    // グループ全体とその出力も除去される。どれか 1 つでも残すと、必須の reasoning を欠いた呼び出しで
    // リトライすることになり、以降の送信すべてで同じ失敗が繰り返される）
    // 【補足】i += unitCalls.length で、ループ変数を進めて呼び出しグループ自体を読み飛ばす。
    const unitCalls = followingCallGroup(items, i);
    if (unitCalls.length > 0) {
      for (const call of unitCalls) {
        droppedCallIds.add(`${call.type}_output:${call.callId}`);
      }
      for (let k = 1; k <= unitCalls.length; k++) {
        unitDroppedOriginals.add(items[i + k]);
      }
      i += unitCalls.length;
      droppedUnits++;
      justDroppedUnit = true;
    }
    // A signature-only item has nothing human-readable to preserve; keeping
    // it as an empty assistant message would add a blank turn.
    // （署名（暗号化内容）だけのアイテムには人が読める内容が無い。空の assistant メッセージとして
    // 残すと空白のターンが増えるだけなので、削除する）
    if (fallbackTexts.length === 0) {
      if (unitCalls.length > 0) {
        unitDroppedOriginals.add(item);
      }
      continue;
    }
    rewritten.push({
      type: 'message',
      role: 'assistant',
      content: fallbackTexts.join('\n'),
    });
  }
  // A kept reasoning item can still end up bare: two episodes replay
  // adjacently over one call group, and the later episode's unit drop removes
  // the item the earlier episode was followed by. The endpoint pairs such a
  // replayed reasoning with the call group that followed it, so a bare one
  // 400s the retry the same way. Downgrade such an episode like a rejected
  // one, keeping its summary text; an episode whose follower survived (even
  // as a downgraded message) or whose follower owed no call group stays.
  // Scan right to left so a chain of adjacent episodes settles in one pass.
  //
  // 日本語
  // 残した reasoning アイテムでも、相方を失って「裸（bare）」になることがある。2 つのエピソードが
  // 1 つの呼び出しグループの上に隣接して再送され、後のエピソードのユニット削除が、前のエピソードの
  // 直後にあったアイテムを取り除いてしまうケースである。エンドポイントはそうした reasoning を直後の
  // 呼び出しグループと対にするため、裸の reasoning があるとリトライも同じく 400 になる。
  // そこで、そのエピソードも拒否されたものと同様にダウングレードする（要約テキストは残す）。
  // 直後のアイテムが残っている（ダウングレードされたメッセージとしてでも）場合や、直後のアイテムが
  // 呼び出しグループを持たない場合はそのまま残す。
  // 隣接エピソードの連鎖が 1 パスで決着するよう、右から左へ走査する。
  // 【補足】右から走査することで、後ろの reasoning が削除されて unitDroppedOriginals に追加されると、
  // その前の reasoning の判定にすぐ反映される。最後に reverse() で元の順に戻す。
  const finalized: ResponsesApiInputItem[] = [];
  for (let j = rewritten.length - 1; j >= 0; j--) {
    const item = rewritten[j];
    if (!isReasoningItem(item)) {
      finalized.push(item);
      continue;
    }
    const originalIndex = items.indexOf(item);
    const successor =
      originalIndex >= 0 && originalIndex + 1 < items.length
        ? items[originalIndex + 1]
        : undefined;
    if (successor !== undefined && unitDroppedOriginals.has(successor)) {
      changed = true;
      const fallbackTexts = extractReasoningFallbackTexts(item);
      if (fallbackTexts.length > 0) {
        finalized.push({
          type: 'message',
          role: 'assistant',
          content: fallbackTexts.join('\n'),
        });
      } else {
        unitDroppedOriginals.add(item);
      }
      continue;
    }
    finalized.push(item);
  }
  finalized.reverse();
  if (droppedUnits > 0) {
    debugLogger.debug(
      `Downgrade removed ${droppedUnits} reasoning/call unit(s); their tool calls and results are not part of the retry.`,
    );
  }
  return changed ? finalized : items;
}

function exceedsMax(
  item: ResponsesApiReasoningItem,
  maxLength: number | null,
): boolean {
  // No trustworthy maximum: every replayed reasoning item is suspect.
  // （信頼できる最大値が無い場合は、再送された reasoning アイテムすべてを疑わしいものとして扱う）
  return maxLength === null || item.id.length > maxLength;
}

function isReasoningItem(
  item: ResponsesApiInputItem | undefined,
): item is ResponsesApiReasoningItem {
  return (
    typeof item === 'object' &&
    item !== null &&
    item.type === 'reasoning' &&
    typeof (item as ResponsesApiReasoningItem).id === 'string'
  );
}

/**
 * Extracts human-readable fallback text when a rejected or orphaned `reasoning`
 * item is downgraded into a plain assistant message. Prefers `summary_text`
 * entries (encrypted OpenAI reasoning items) and falls back to plaintext
 * `reasoning_text` entries in `item.content` when `summary` is empty so
 * plaintext reasoning items preserve their context instead of being dropped.
 *
 * 日本語
 * 拒否された、または孤立した `reasoning` アイテムを通常の assistant メッセージに格下げする際の、
 * 人が読めるフォールバックテキストを抽出する。`summary_text` エントリ（暗号化された OpenAI の
 * reasoning アイテム）を優先し、`summary` が空なら `item.content` 内の平文 `reasoning_text`
 * エントリにフォールバックする。これにより平文 reasoning も削除されずに文脈を保てる。
 */
function extractReasoningFallbackTexts(
  item: ResponsesApiReasoningItem,
): string[] {
  const texts: string[] = [];
  if (Array.isArray(item.summary)) {
    for (const entry of item.summary) {
      if (
        typeof entry === 'object' &&
        entry !== null &&
        entry.type === 'summary_text' &&
        typeof entry.text === 'string' &&
        entry.text.length > 0
      ) {
        texts.push(entry.text);
      }
    }
  }
  if (texts.length === 0 && Array.isArray(item.content)) {
    for (const entry of item.content) {
      if (
        typeof entry === 'object' &&
        entry !== null &&
        entry.type === 'reasoning_text' &&
        typeof entry.text === 'string' &&
        entry.text.length > 0
      ) {
        texts.push(entry.text);
      }
    }
  }
  return texts;
}

/**
 * A maximum is trusted only when the matched message names exactly one
 * `input[N].id` -- the matched one -- and exactly one maximum. Anything else
 * (a maximum quoted for a different parameter, or two parameters sharing one
 * sentence) is an association we cannot verify.
 *
 * 日本語
 * 最大値を信頼するのは、該当メッセージが `input[N].id` をちょうど 1 つ（照合済みのもの）だけ挙げ、
 * かつ最大値もちょうど 1 つだけ挙げている場合に限る。それ以外（別パラメーターについての最大値の
 * 引用や、1 文中で 2 つのパラメーターが 1 つの最大値を共有する等）は検証できない対応付けとみなす。
 */
function extractMaxLength(
  message: string | undefined,
  param: string,
): number | null {
  if (!message) return null;
  const references = message.match(PARAM_REFERENCE_PATTERN);
  if (!references || references.length !== 1 || references[0] !== param) {
    return null;
  }
  const maxima = message.match(MAXIMUM_LENGTH_PATTERN);
  if (!maxima || maxima.length !== 1) return null;
  const digits = /\d+/.exec(maxima[0]);
  if (!digits) return null;
  const value = Number(digits[0]);
  if (!Number.isSafeInteger(value) || value <= 0) return null;
  return value;
}

/**
 * Normalize the body to the text to scan. A primitive or array body is not
 * the structured error envelope this classifier is allowed to act on.
 *
 * 日本語
 * ボディを走査対象のテキストに正規化する。プリミティブや配列のボディは、この分類器が
 * 判定してよい構造化エラーの封筒（envelope）ではないので undefined を返す。
 * 【補足】オブジェクトで渡された場合は JSON.stringify で文字列化する。
 */
function toEnvelopeText(responseBody: unknown): string | undefined {
  let text: string;
  if (typeof responseBody === 'string') {
    text = responseBody;
  } else if (
    typeof responseBody === 'object' &&
    responseBody !== null &&
    !Array.isArray(responseBody)
  ) {
    try {
      text = JSON.stringify(responseBody);
    } catch {
      return undefined;
    }
    if (typeof text !== 'string') return undefined;
  } else {
    return undefined;
  }
  if (text.length > MAX_BODY_CHARS) return undefined;
  // JSON's grammar admits exactly four whitespace characters around a value.
  // `String.prototype.trim` admits many more -- vertical tab, form feed,
  // no-break space -- so trimming here would quietly accept, and then act on,
  // bodies that are not JSON at all. (The trailing side is enforced by the
  // scanner, which requires JSON whitespace past the top-level object.)
  //
  // 日本語
  // JSON の文法が値の前後に認める空白文字はちょうど 4 種類。`String.prototype.trim` は
  // 垂直タブ・改ページ・ノーブレークスペースなどそれ以上を受け入れるため、ここで trim すると
  // JSON ではないボディを黙って受け入れて判定してしまう。（末尾側はスキャナーが、トップレベル
  // オブジェクトの後に JSON 空白しか無いことを強制している）
  let start = 0;
  while (start < text.length && isJsonWhitespace(text[start]!)) start++;
  return text[start] === '{' ? text.slice(start) : undefined;
}

/**
 * Read `text` as exactly one top-level JSON object. Returns `undefined` for
 * anything else: an unbalanced object or string, a duplicated key,
 * non-whitespace past the top-level object, an escape JSON does not define,
 * or more than `budget` objects.
 *
 * With `repairErrorMessage`, and only then, a raw newline, tab or carriage
 * return inside the top-level `error.message` string is re-escaped instead of
 * rejected -- the one damage pattern proxies are known to produce.
 *
 * 日本語
 * `text` をトップレベルの JSON オブジェクトちょうど 1 つとして読む。それ以外はすべて
 * `undefined` を返す: 釣り合わないオブジェクトや文字列、重複キー、トップレベルオブジェクトの
 * 後ろの非空白文字、JSON が定義しないエスケープ、`budget` を超えるオブジェクト数。
 *
 * `repairErrorMessage` が true の場合に限り、トップレベル `error.message` 文字列内の生の
 * 改行・タブ・復帰は拒否せずに再エスケープする。これはプロキシが生じさせることが知られている
 * 唯一の破損パターンである。
 */
function readEnvelope(
  text: string,
  budget: number,
  repairErrorMessage: boolean,
): Envelope | undefined {
  const normalized = normalizeEnvelope(text, budget, repairErrorMessage);
  if (!normalized) return undefined;
  try {
    return { value: JSON.parse(normalized.json), objects: normalized.objects };
  } catch {
    return undefined;
  }
}

interface NormalizedEnvelope {
  readonly json: string;
  readonly objects: number;
}

// 【補足】normalizeEnvelope() のスキャナーが使う、現在開いているコンテナ（オブジェクト or 配列）の
// 状態。スタックに積んで入れ子を追跡する。keys は重複キー検出用、atKey は「次の文字列がキーか値か」。
interface Container {
  readonly object: boolean;
  readonly keys: Set<string>;
  /** True only for the object that is the top-level `error` member. （トップレベルの `error` メンバーであるオブジェクトのときだけ true） */
  readonly recognizedError: boolean;
  atKey: boolean;
  /** The key whose value is being read, so a value knows its own path. （現在読んでいる値のキー。値が自身のパスを把握できるようにする） */
  key: string | undefined;
}

// 【補足】1 文字ずつ走査する簡易 JSON スキャナー。構文の正しさ（括弧の対応・後続ゴミ・重複キー・
// オブジェクト数上限）を検証しつつ、文字列リテラルは readStringLiteral() で厳密 JSON に再エンコード
// して out に積む。最終的に JSON.parse に渡せる文字列（json）を返す。数値やリテラル（true 等）の
// 妥当性はここでは見ず、後段の JSON.parse に任せている。
function normalizeEnvelope(
  text: string,
  budget: number,
  repairErrorMessage: boolean,
): NormalizedEnvelope | undefined {
  const out: string[] = [];
  const stack: Container[] = [];
  let objects = 0;
  let closed = false;
  let i = 0;

  while (i < text.length) {
    const ch = text[i]!;
    // Past the single top-level object nothing but whitespace may follow;
    // trailing garbage means we are not reading the body we think we are.
    // （単一のトップレベルオブジェクトの後には空白以外来てはならない。末尾にゴミがあるなら、
    // 想定しているボディを読んでいないということ）
    if (closed) {
      if (!isJsonWhitespace(ch)) return undefined;
      i++;
      continue;
    }
    if (ch === '"') {
      const top = stack[stack.length - 1];
      const atKey = top?.object === true && top.atKey;
      // The repair is for one string only: the message of the top-level
      // `error` member, which is where a proxy quotes the upstream body.
      // （修復は 1 つの文字列だけが対象: トップレベル `error` メンバーの message。プロキシが
      // 上流ボディを引用するのはそこだから）
      const repairable =
        repairErrorMessage &&
        top?.object === true &&
        !atKey &&
        top.recognizedError &&
        top.key === 'message';
      const literal = readStringLiteral(text, i, repairable);
      if (!literal) return undefined;
      if (top?.object && top.atKey) {
        // A key declared twice makes the object's meaning reader-dependent.
        // （同じキーが 2 回宣言されると、オブジェクトの意味がパーサー実装依存になるので拒否する）
        if (top.keys.has(literal.value)) return undefined;
        top.keys.add(literal.value);
        top.atKey = false;
        top.key = literal.value;
      }
      out.push(literal.json);
      i = literal.next;
      continue;
    }
    if (ch === '{' || ch === '[') {
      const object = ch === '{';
      if (object && ++objects > budget) return undefined;
      const parent = stack[stack.length - 1];
      stack.push({
        object,
        keys: new Set(),
        recognizedError:
          object &&
          stack.length === 1 &&
          parent?.object === true &&
          parent.key === 'error',
        atKey: object,
        key: undefined,
      });
    } else if (ch === '}' || ch === ']') {
      const top = stack.pop();
      if (!top || top.object !== (ch === '}')) return undefined;
      if (stack.length === 0) closed = true;
    } else if (ch === ',') {
      const top = stack[stack.length - 1];
      if (top?.object) {
        top.atKey = true;
        top.key = undefined;
      }
    }
    out.push(ch);
    i++;
  }

  if (!closed || stack.length > 0) return undefined;
  return { json: out.join(''), objects };
}

function isJsonWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

/**
 * Read one JSON string literal starting at the opening quote, returning both
 * its unescaped value and a strictly valid JSON re-encoding of it. Only the
 * escapes JSON defines are accepted. A raw control character is rejected
 * unless `repairable` says this is the proxied message and the character is
 * one of the three proxies actually splice, in which case it is kept and
 * re-escaped.
 *
 * 日本語
 * 開きクォートの位置から JSON 文字列リテラルを 1 つ読み、エスケープ解除した値と、厳密に妥当な
 * JSON への再エンコードの両方を返す。JSON が定義するエスケープのみ受け付ける。生の制御文字は
 * 拒否するが、`repairable` がこれはプロキシ経由のメッセージだと示し、かつその文字がプロキシが
 * 実際に挿入する 3 文字のいずれかである場合に限り、保持したうえで `\uXXXX` 形式に再エスケープする。
 * 【補足】戻り値の next は閉じクォートの次の位置（呼び出し側の走査再開位置）。
 */
function readStringLiteral(
  text: string,
  start: number,
  repairable: boolean,
): { value: string; json: string; next: number } | undefined {
  let value = '';
  let json = '"';
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '"') return { value, json: `${json}"`, next: i + 1 };
    if (ch === '\\') {
      const escape = text[i + 1];
      if (escape === 'u') {
        const hex = text.slice(i + 2, i + 6);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) return undefined;
        value += String.fromCharCode(parseInt(hex, 16));
        json += text.slice(i, i + 6);
        i += 6;
        continue;
      }
      const simple = escape === undefined ? undefined : SIMPLE_ESCAPES[escape];
      if (simple === undefined) return undefined;
      value += simple;
      json += `\\${escape}`;
      i += 2;
      continue;
    }
    const code = ch.charCodeAt(0);
    if (code < 0x20) {
      if (!repairable || !REPAIRABLE_CONTROLS.has(ch)) return undefined;
      value += ch;
      json += `\\u${code.toString(16).padStart(4, '0')}`;
      i++;
      continue;
    }
    value += ch;
    json += ch;
    i++;
  }
  return undefined;
}

/** Metadata-only counter for the retry diagnostic. （リトライ時の診断ログ用に reasoning アイテム数だけを数える。内容は扱わない） */
export function countReasoningItems(items: ResponsesApiInputItem[]): number {
  return items.filter(isReasoningItem).length;
}

// 【補足】400 かつエラーコード `invalid_encrypted_content`（再送した暗号化 reasoning を
// 復号できない。【推測】例: 別アカウント/別モデルで生成されたもの）かを判定する。直接の error だけでなく、
// 特定ゲートウェイの `routify_response.error_detail` に包まれた形式にも対応する。
// 呼び出し元: responses-pipeline.ts の connect()（ResponsesApiError.encryptedReasoningRejected に格納）。
export function isEncryptedReasoningRejection(
  status: number,
  responseBody: string,
): boolean {
  if (status !== 400 || responseBody.length > MAX_BODY_CHARS) return false;
  // Some gateways return one SSE data frame even on a non-2xx response.
  // （ゲートウェイによっては非 2xx 応答でも SSE の data フレームを 1 つ返すため、"data: " を剥がす）
  const text = toEnvelopeText(responseBody.replace(/^data: ?/, ''));
  if (!text) return false;
  const envelope = readEnvelope(text, MAX_OBJECT_CANDIDATES, false);
  if (!envelope || !isPlainObject(envelope.value)) return false;
  const direct = readErrorMember(envelope.value);
  if (direct) return direct['code'] === 'invalid_encrypted_content';

  const gateway = envelope.value['routify_response'];
  if (
    !isPlainObject(gateway) ||
    gateway['success'] !== false ||
    gateway['status'] !== 400
  )
    return false;
  const error = readErrorMember(gateway['error_detail']);
  return error?.['code'] === 'invalid_encrypted_content';
}

// 【補足】暗号化 reasoning 拒否時のダウングレード。どの id が悪いか特定できないため、
// maxLength: null（＝すべての reasoning を疑わしいとみなす）で downgradeRejectedReasoningItems に委譲する。
// namedIndex には最初の reasoning の位置を渡す（reasoning が無ければ -1 となり、何も変わらない）。
export function downgradeEncryptedReasoningItems(
  items: ResponsesApiInputItem[],
): ResponsesApiInputItem[] {
  return downgradeRejectedReasoningItems(items, {
    namedIndex: items.findIndex(isReasoningItem),
    maxLength: null,
  });
}
