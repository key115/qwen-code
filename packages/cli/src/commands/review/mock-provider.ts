/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen review mock-provider`: an OpenAI-compatible endpoint the review can
// drive the real product against, and a JSONL record of every request it saw.
//
// Measured across 94 hand-written mock servers in this repo's own verification
// sessions — the single most-rewritten artifact in that corpus, median 3.3 KB
// each. What they share is the protocol; what they differ on is the answer:
//
//   93%  SSE framing        92%  a `[DONE]` terminator
//   73%  /v1/chat/completions   69%  a usage block
//   62%  a request log on disk
//
// ...and below that the agreement stops. 43% emit `tool_calls`, but across
// those the SSE SKELETON is unanimous (41/41 carry the chunk `index`) while the
// CONTENT is not: thirteen distinct tool names, four of them appearing exactly
// once, `run_shell_command` the most common at 29%. Request classification is
// 20%, scenario switching 14%. So the split is not "how much mock to ship" but
// which half: **the protocol is a fixture, the answer is a judgement**.
//
// This command owns the fixture. The caller supplies a responder module that
// says what to reply with — text, or a tool call by name and arguments — and
// never has to get `data:` framing, chunk indices, `finish_reason` or the
// terminator right again.
//
// TWO PROTOCOLS, one responder. `/v1/chat/completions` speaks OpenAI and
// `/v1/messages` speaks Anthropic; the caller writes one responder and gets
// whichever wire the product under test dials.
//
// The corpus argues for the first and NOT the second — 73% of those 94 mocks
// spoke OpenAI, exactly one spoke Anthropic. The product argues the other way:
// `anthropicContentGenerator/` is 11,618 lines and three PRs touched it in the
// last three months, #8163 and #8166 among them. One of those was settled by
// posting the two branches' actual bytes to a real Anthropic endpoint and
// reading back 400 versus 200 — which is the honest reading of "only one mock
// exists": not that nobody needed it, but that faking it was harder than
// finding a real endpoint.
//
// So the Anthropic shapes here are taken from THIS repo's own generator rather
// than from memory: the six SSE events it parses, the four delta types
// (`text_delta`, `input_json_delta`, `thinking_delta`, `signature_delta`), the
// four usage fields including the cache counters, and the three content-block
// types. A mock whose protocol came from the author's recollection would be
// testing the recollection.
//
// WHAT IT IS STILL NOT. Anything that is not one of those two wires: 23% of
// the corpus stood up the project's own HTTP service, and single cases faked
// MCP/JSON-RPC and OAuth. For those the tool is `drive`, which owns readiness,
// completion and cleanup for ANY process a reviewer starts.
//
// Two things it fixes that the corpus did by hand:
//
//   - **The port.** 67 of 94 read it from an env var, i.e. the caller picks a
//     number and hopes; only two asked the OS. This listens on 0 and reports
//     what it got, so two reviews on one machine cannot collide.
//   - **The record.** The request log is where an A/B gets its evidence: run
//     the same drive against two trees and diff the request sequences. That
//     only works if the format is the same on both sides, so it is JSONL here
//     and not "whatever this session's mock happened to print".
// qwen review mock-provider は実際の製品を接続して検証できる OpenAI 互換エンドポイントを用意し、受けた全リクエストを JSONL に記録する。
// このリポジトリの検証セッションで手書きされたモックサーバー94個は、繰り返し作り直された成果物で最も多く、各サイズの中央値は3.3 KB。
// 共通したのはプロトコルで、SSE が93%、[DONE] 終端が92%、OpenAI の補完経路が73%、使用量が69%、ディスク上のリクエストログが62%だった。
// 43%がツール呼び出しを返し、41個すべてがチャンクの index を含んだが、ツール名は13種類に分かれ、4つは1回限り。
// 最多の run_shell_command でも29%。
// リクエスト分類は20%、シナリオ切り替えは14%だった。
// 共通の通信形式をフィクスチャにし、どんな応答にするかの判断は呼び出し元に任せる。
// 応答モジュールがテキストまたはツール名と引数を返せば、data: の枠、チャンク番号、finish_reason、終端はこのコマンドが扱う。
// 1つの応答関数で /v1/chat/completions の OpenAI 形式と /v1/messages の Anthropic 形式に対応し、製品が接続した方を使う。
// 調査例では OpenAI が73%、Anthropic は1個だけだったが、製品の anthropicContentGenerator/ は11,618行あり、過去3か月に #8163、#8166 を含む3つの PR で変更された。
// ある検証は2つのブランチの実際のバイトを実サービスに送り、400と200の差で判定した。
// 需要がないのではなく、実サービスを使うよりモックを作る方が難しかった。
// そこで Anthropic の形式は記憶に頼らず、製品が読む6つの SSE イベント、text_delta・input_json_delta・thinking_delta・signature_delta の4種類の差分、キャッシュのカウンターを含む4つの使用量フィールド、3種類の内容ブロックに合わせる。
// 作者の記憶から作ったプロトコルのモックでは、検証しているのはその記憶になってしまう。
// それでも対象外なのは、この2つのプロトコル以外のすべて。
// 調査例の23%が起動したプロジェクト自身の HTTP サービスや、少数の MCP/JSON-RPC・OAuth を扱う場合は、任意のプロセスの準備・完了・後始末を管理する drive を使う。
// 手作業だったポートとログの扱いも揃える。
// 94個中67個が環境変数で空いていそうな番号を指定し、OS に選ばせたのは2個だけ。
// ここでは0番で待ち受けて割り当て先を報告し、同居するレビューの衝突を避ける。
// A/B の証拠は同じ手順で2つのツリーが送ったリクエスト列の差なので、両側を共通の JSONL で記録する。

// 【補足】このファイルの役割: `qwen review mock-provider --log <jsonl> [--responder <module>] [--ttl 秒] [--out <json>]` の実装。
// packages/cli/src/commands/review.ts でサブコマンドとして登録される。
// 主な利用者は /review のレビューエージェントで、lib/agent-briefs.ts の指示文が「モックを起動し、PR ツリーと
// base-tree の両方で製品（qwen CLI）を drive して、記録されたリクエスト列を比較せよ」と案内する。
// 製品側は OpenAI 互換 API（/v1/chat/completions）か Anthropic API（/v1/messages）を呼ぶ LLM クライアントなので、
// 本物の LLM の代わりにこのローカル HTTP サーバーへ向けることで、ネットワーク不要・決定的な応答で挙動を比較できる。
// 構成: 応答の検証（replyProblem）→ ワイヤ形式への変換（chunksFor / completionFor / anthropicStream / anthropicMessage）
// → HTTP サーバー（startMockProvider）→ yargs コマンド（mockProviderCommand）。

import type { CommandModule } from 'yargs';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { writeStdoutLine, writeStderrLine } from '../../utils/stdioHelpers.js';

/** What a responder may ask this command to send back. */
// 応答関数がこのコマンドに返送を依頼できる値。
// 【補足】判別可能なユニオン型（discriminated union に近いもの）。どのキーを持つかで種類を判別する:
//   { text } = テキスト応答 / { tool, args } = ツール呼び出し（Tool Calling）/ { status, body } = 任意の HTTP エラー応答など。
// 呼び出し側では `'tool' in reply` のような in 演算子で絞り込む（型ガード）。Java の sealed interface + instanceof に近い。
export type MockReply =
  | { text: string }
  | { tool: string; args?: unknown }
  | { status: number; body?: unknown };

/** Which wire the product dialled. The responder may branch on it; most won't. */
// 製品が使った通信プロトコル。
// 応答関数は必要に応じてこれで分岐できるが、多くの場合は不要。
export type MockWire = 'openai' | 'anthropic';

/** One request, as the responder sees it and as the log records it. */
// 応答関数が受け取り、ログに記録する1件のリクエスト。
export interface MockRequest {
  /**
   * `openai` for `/v1/chat/completions`, `anthropic` for `/v1/messages`.
   * Recorded as well as passed: an A/B whose two sides dialled different wires
   * is not comparing the same thing, and the log is where that shows.
   */
  // /v1/chat/completions は openai、/v1/messages は anthropic。
  // A/B の両側で違うプロトコルを使えば条件が揃わないため、応答関数に渡すとともに記録にも残す。
  wire: MockWire;
  method: string;
  path: string;
  /** Parsed JSON body when there was one, else null. */
  // JSON 本文があればその解析結果。
  // なければ null。
  body: Record<string, unknown> | null;
  /** `messages` flattened to text, in order — what a responder branches on. */
  // 応答関数が内容に応じて分岐できるよう、messages を順番のとおりテキストにまとめたもの。
  text: string;
  /** True when the caller asked for a stream; false for a side query. */
  // 呼び出し元がストリームを要求したときは true、補助クエリのときは false。
  stream: boolean;
  /**
   * 1-based count of the requests the RESPONDER was asked about — a responder
   * that answers the Nth call needs this, and it needs it to be its own N.
   * `null` in a record for anything the responder was never asked about.
   *
   * Everything the responder does not see is excluded, and finding them took
   * two passes: `/v1/models` first (counting it gave `[1, 3]` for two calls),
   * then, in a mixed run, a models call REUSING the previous number and a
   * refused request incrementing past it — `[1, 2, 2, 3, 4, 5]`. A responder
   * keyed on its Nth call reads a sequence like that and fires on the wrong
   * request.
   */
  // 応答関数が実際に受けたリクエストだけに付ける1始まりの番号。
  // 何回目かで動作を変える応答関数にとって、自身が受けた順序と一致する必要がある。
  // それ以外はログで null。
  // 以前はモデル一覧も数えて2回の呼び出しが1番・3番になり、それを修正した後も、混在時に一覧が直前の番号を再利用し、拒否した要求が番号を進めたため、応答が誤ったリクエストで発動していた。
  n: number | null;
}

/**
 * What the responder is handed. `n` is never null here — the responder is only
 * ever called for a request that spent one, which is the invariant the type
 * states rather than leaves to a comment.
 */
// 応答関数に渡す値。
// 実際に番号を使ったリクエストだけに応答関数を呼ぶので、ここで n が null にならないことを型で表す。
export type RespondedRequest = MockRequest & { n: number };

// 【補足】呼び出し元（レビューエージェント）が書く応答関数の型。同期で値を返しても、Promise を返してもよい。
export type Responder = (
  req: RespondedRequest,
) => MockReply | Promise<MockReply>;

// 【補足】起動後に標準出力（と --out）へ JSON で出すレポート。baseUrl を製品の API 接続先に設定して使う。
export interface MockProviderReport {
  /** The port the OS gave us — never one this command or its caller chose. */
  // コマンドや呼び出し元で決めず、OS が割り当てたポート。
  port: number;
  baseUrl: string;
  logPath: string;
  note: string;
}

/** Flatten `messages[].content` the way every hand-written mock had to. */
// 手書きの各モックで必要だった変換に従い、messages の各 content をテキストにまとめる。
export function messagesText(body: Record<string, unknown> | null): string {
  const msgs = Array.isArray(body?.['messages']) ? body['messages'] : [];
  const one = (m: unknown): string => {
    const c = (m as { content?: unknown })?.content;
    if (typeof c === 'string') return c;
    if (Array.isArray(c))
      return c
        .map((p) => String((p as { text?: unknown })?.text ?? ''))
        .join('');
    return '';
  };
  return (msgs as unknown[]).map(one).join('\n');
}

// 【補足】OpenAI 形式の SSE（Server-Sent Events）1 イベントを作る。各イベントは「data: <JSON>」+ 空行で区切る。
const enc = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;

/**
 * Ceiling on a request body, and on what the record keeps of one.
 *
 * Neither was bounded. Measured: a 40 MiB POST was read whole into memory,
 * handed to the responder, and then written to the JSONL twice — once as the
 * request and once inside the reply record — leaving an 80 MiB log. `drive`
 * had just grown an 8 MiB log cap for exactly this hazard, and this served as
 * a larger door beside it: the review's own machine is the one that fills up,
 * and `build-test`'s disk floors exist because that already happened once.
 *
 * A body over the ceiling is refused with 413 rather than truncated. A
 * truncated body parses to different JSON, which would make the mock answer a
 * request the client never sent — a behaviour difference introduced by the
 * harness, which is the one thing it must never do.
 *
 * 日本語
 * リクエスト本文の上限であり、記録に残す量の上限でもある。
 *
 * 以前はどちらにも上限がなかった。実測では 40 MiB の POST が丸ごとメモリに読み込まれて応答関数に渡され、
 * さらに JSONL にリクエストとして 1 回、応答の記録内で 1 回の計 2 回書かれ、80 MiB のログになった。
 * drive はちょうどこの危険のために 8 MiB のログ上限を設けたばかりで、ここはその隣にあるより大きな抜け穴だった。
 * ディスクが埋まるのはレビューを実行しているマシン自身であり、build-test のディスク残量下限も実際に一度それが起きたために存在する。
 *
 * 上限を超えた本文は切り詰めずに 413 で拒否する。切り詰めた本文は別の JSON として解析され、
 * クライアントが送っていないリクエストにモックが答えることになる。
 * それは検証用の仕組み（ハーネス）が持ち込む挙動の差であり、決して起こしてはならない。
 */
const BODY_MAX_BYTES = 4 * 1024 * 1024;
/** How much of a request's text the record keeps. The evidence is the SHAPE. */
// 1件のリクエストのテキストを記録にどこまで残すか。
// 比較に必要なのはリクエストの形。
const RECORD_TEXT_MAX = 8 * 1024;

/**
 * Is this something the responder is allowed to have returned?
 *
 * The responder is the caller's module, and a caller's module is exactly the
 * kind of thing that returns `undefined` from a branch nobody took. Measured,
 * before this existed: `undefined`, `null`, a bare string, a `status` that was
 * not a number, and `args` holding a circular reference each left the request
 * **hanging** — no response at all. That is the worst shape it could take here:
 * the product under test waits, `drive` eventually reports `timed-out`, and a
 * bug in the harness has been presented as the behaviour of the diff.
 *
 * An empty `{}` was worse in its own way — a 200 with an empty completion,
 * indistinguishable from a model that legitimately said nothing.
 */
// 呼び出し元の応答モジュールが返してよい値かを確認する。
// 通らなかった分岐から undefined が返ることなどがある。
// 以前は undefined、null、文字列、数値でない status、循環参照のある args で何も応答せず、待機した製品を drive がタイムアウトと報告して、検証コード側の不具合が差分の挙動に見えてしまった。
// 空のオブジェクトだと空の200応答になり、モデルが正当に何も返さなかった場合と区別できなかった。
// 【補足】戻り値: 問題なしなら null、問題があればその説明文。startMockProvider() はこの文を Error にして 500 応答へ変換する。
// 判定の優先順は status → tool → text（複数のキーを持つ場合は先に該当したもので判定される）。
export function replyProblem(r: unknown): string | null {
  if (r === null || typeof r !== 'object')
    return `responder returned ${r === undefined ? 'undefined' : JSON.stringify(r)}; it must return {text} | {tool, args?} | {status, body?}`;
  const o = r as Record<string, unknown>;
  if ('status' in o) {
    const st = o['status'];
    if (
      !(
        typeof st === 'number' &&
        Number.isInteger(st) &&
        st >= 100 &&
        st <= 599
      )
    )
      return `responder returned a non-HTTP status ${JSON.stringify(st)}`;
    // The same guard the tool branch has, and for the same reason — it was on
    // that branch only. Measured: `{status: 500, body: circularObj}` passed
    // validation, and `record()`'s `JSON.stringify` then threw "Converting
    // circular structure to JSON" as an unhandled rejection, so the request
    // hung and the drive around it timed out. One-directional reasoning:
    // whether a reply can be serialised is a property of the reply, not of the
    // branch it arrived on.
    // ツール用分岐にだけあった直列化の検査を、同じ理由でここにも適用する。
    // 以前はステータス応答の循環参照のある本文が通り、記録時の JSON.stringify が「Converting circular structure to JSON」を投げて未処理の Promise 拒否（unhandled rejection）になり、要求も drive も待ち続けた。
    // 直列化できるかは応答自体の性質で、どの分岐を通ったかによらない。
    try {
      JSON.stringify(o['body'] ?? {});
    } catch {
      return 'responder returned a status body that cannot be serialised (a circular reference?)';
    }
    return null;
  }
  if ('tool' in o) {
    if (typeof o['tool'] !== 'string' || o['tool'] === '')
      return `responder returned an empty or non-string tool name ${JSON.stringify(o['tool'])}`;
    try {
      JSON.stringify(o['args'] ?? {});
    } catch {
      return 'responder returned tool args that cannot be serialised (a circular reference?)';
    }
    return null;
  }
  if ('text' in o)
    return typeof o['text'] === 'string'
      ? null
      : `responder returned a non-string text ${JSON.stringify(o['text'])}`;
  return `responder returned an object with none of text/tool/status: ${JSON.stringify(o).slice(0, 80)}`;
}

/** Trim a recorded field, saying so, so a diff of two logs stays honest. */
// 2つのログを正しく比較できるよう、記録するフィールドを切り詰める際にその事実を示す。
function forRecord(v: string): string {
  return v.length <= RECORD_TEXT_MAX
    ? v
    : `${v.slice(0, RECORD_TEXT_MAX)}…[${v.length - RECORD_TEXT_MAX} more characters]`;
}

/**
 * The request as the RECORD should hold it.
 *
 * Trimming `text` alone left `body` spread into the same entry carrying the
 * identical payload: measured, a 200 KB system prompt produced an 8 KB `text`
 * and a 205 KB log. The evidence an A/B needs is the request's SHAPE — which
 * wire, which n, streaming or not, and enough text to tell two runs apart — so
 * the parsed body is summarised by its keys rather than copied.
 */
// ログ向けのリクエスト表現。
// text だけを切り詰めると、同じ内容の body が残り、200 KB のシステムプロンプトで text が8 KB でもログが205 KB になった。
// A/B で必要なのはプロトコル、順番、ストリームの有無、2つの実行を区別できるテキストなので、解析済み本文はコピーせずキーで要約する。
function forRecordReq(r: MockRequest): Record<string, unknown> {
  return {
    method: r.method,
    path: r.path,
    wire: r.wire,
    n: r.n,
    stream: r.stream,
    text: forRecord(r.text),
    bodyKeys: r.body ? Object.keys(r.body) : [],
  };
}

/**
 * One SSE chunk in the shape the protocol requires.
 *
 * `index` is unanimous across every hand-written mock that emitted a tool call
 * (41 of 41) — which is what makes this a fixture rather than a choice.
 */
// プロトコルが要求する形式の SSE チャンク1つ。
// ツール呼び出しを返す手書きモック41個すべてが index を持つので、共通フィクスチャの仕様とする。
export function chunk(
  delta: Record<string, unknown>,
  finish: string | null = null,
): Record<string, unknown> {
  return {
    id: 'chatcmpl-qwen-review-mock',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: 'qwen-review-mock',
    choices: [{ index: 0, delta, finish_reason: finish }],
  };
}

/** The chunk sequence for a reply — the half the caller should never write. */
// 1つの応答を送るチャンクの並び。
// 呼び出し元が書く必要のない部分。
// 【補足】OpenAI ストリーミング応答の並び:
//   1. role: 'assistant' を宣言する最初のチャンク
//   2a. ツール呼び出しなら tool_calls を 1 チャンクで送り、finish_reason='tool_calls' で終了
//   2b. テキストなら 40 文字ずつに分割した content チャンク群を送り、finish_reason='stop' で終了
// （{status} 応答はここに来る前に HTTP ステータスとして返されるため、2b の空テキスト扱いになることは通常ない）
// 終端の `data: [DONE]` は呼び出し側（startMockProvider）が付ける。
export function chunksFor(reply: MockReply): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [
    chunk({ role: 'assistant', content: '' }),
  ];
  if ('tool' in reply) {
    out.push(
      chunk({
        tool_calls: [
          {
            index: 0,
            id: `call_${reply.tool}_1`,
            type: 'function',
            function: {
              name: reply.tool,
              arguments: JSON.stringify(reply.args ?? {}),
            },
          },
        ],
      }),
      chunk({}, 'tool_calls'),
    );
    return out;
  }
  if ('text' in reply) {
    for (const piece of reply.text.match(/[\s\S]{1,40}/g) ?? [])
      out.push(chunk({ content: piece }));
  }
  out.push(chunk({}, 'stop'));
  return out;
}

/** A non-streaming answer, for the side queries 20% of the corpus classified. */
// 調査対象の20%が区別していた補助クエリに対する、ストリームなしの応答。
export function completionFor(reply: MockReply): Record<string, unknown> {
  const message =
    'tool' in reply
      ? {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              index: 0,
              id: `call_${reply.tool}_1`,
              type: 'function',
              function: {
                name: reply.tool,
                arguments: JSON.stringify(reply.args ?? {}),
              },
            },
          ],
        }
      : { role: 'assistant', content: 'text' in reply ? reply.text : '' };
  return {
    id: 'chatcmpl-qwen-review-mock',
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: 'qwen-review-mock',
    choices: [
      {
        index: 0,
        message,
        finish_reason: 'tool' in reply ? 'tool_calls' : 'stop',
      },
    ],
    // 69% of the corpus carried one, and a client that reads token counts
    // behaves differently without it — an absent usage block is a behaviour
    // difference the mock introduced, not one the diff did.
    // 調査対象の69%に使用量のブロックがあり、トークン数を読むクライアントではこれがないと挙動が変わる。
    // 省略すると差分ではなくモック自身が違いを作ってしまう。
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  };
}

/** One `event:`/`data:` pair. Anthropic names its events; OpenAI does not. */
// event: と data: の組を1つ出す。
// Anthropic はイベント名を付け、OpenAI は付けない。
function sseEvent(type: string, data: Record<string, unknown>): string {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
}

/**
 * The Anthropic stream for a reply, in the shapes this repo's own generator
 * parses — `message_start`, `content_block_start`, `content_block_delta`,
 * `content_block_stop`, `message_delta`, `message_stop`.
 *
 * There is no `[DONE]`: that is OpenAI's terminator, and a client waiting for
 * `message_stop` would hang on it. The two wires end differently and this is
 * the difference most easily got wrong from memory.
 */
// このリポジトリの生成器が読む順番で、Anthropic の6イベントを送る。
// メッセージ開始、内容ブロックの開始・差分・終了、メッセージの差分・終了の順。
// OpenAI の終端 [DONE] は付けない。
// Anthropic クライアントは message_stop を待つので、終端を取り違えると停止しない。
// 記憶に頼ると特に誤りやすい違い。
// 【補足】対応する製品側のパーサーは packages/core/src/core/anthropicContentGenerator/ 配下。
// usage のトークン数はすべて 0 固定（課金やトークン管理の比較ではなく、リクエストの形を比較するための値）。
export function anthropicStream(reply: MockReply): string {
  const usage = {
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
  };
  let out = sseEvent('message_start', {
    message: {
      id: 'msg_qwen_review_mock',
      type: 'message',
      role: 'assistant',
      model: 'qwen-review-mock',
      content: [],
      stop_reason: null,
      usage,
    },
  });
  if ('tool' in reply) {
    out += sseEvent('content_block_start', {
      index: 0,
      content_block: {
        type: 'tool_use',
        id: `toolu_${reply.tool}_1`,
        name: reply.tool,
        input: {},
      },
    });
    // Streamed as `input_json_delta`, not as a finished object: a client that
    // accumulates partial JSON and one that expects it whole behave
    // differently, and the real API streams it.
    // 完成したオブジェクトではなく input_json_delta として順次送る。
    // 部分 JSON を蓄積するクライアントと完成形を待つクライアントは異なる動作をし、実際の API は逐次送信する。
    out += sseEvent('content_block_delta', {
      index: 0,
      delta: {
        type: 'input_json_delta',
        partial_json: JSON.stringify(reply.args ?? {}),
      },
    });
    out += sseEvent('content_block_stop', { index: 0 });
    out += sseEvent('message_delta', {
      delta: { stop_reason: 'tool_use', stop_sequence: null },
      usage: { output_tokens: 0 },
    });
  } else {
    const text = 'text' in reply ? reply.text : '';
    out += sseEvent('content_block_start', {
      index: 0,
      content_block: { type: 'text', text: '' },
    });
    for (const piece of text.match(/[\s\S]{1,40}/g) ?? [])
      out += sseEvent('content_block_delta', {
        index: 0,
        delta: { type: 'text_delta', text: piece },
      });
    out += sseEvent('content_block_stop', { index: 0 });
    out += sseEvent('message_delta', {
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 0 },
    });
  }
  return out + sseEvent('message_stop', {});
}

/** The non-streaming Anthropic body — content is a BLOCK ARRAY, not a string. */
// ストリームなしの Anthropic 応答。
// content は文字列でなくブロックの配列。
export function anthropicMessage(reply: MockReply): Record<string, unknown> {
  const content =
    'tool' in reply
      ? [
          {
            type: 'tool_use',
            id: `toolu_${reply.tool}_1`,
            name: reply.tool,
            input: reply.args ?? {},
          },
        ]
      : [{ type: 'text', text: 'text' in reply ? reply.text : '' }];
  return {
    id: 'msg_qwen_review_mock',
    type: 'message',
    role: 'assistant',
    model: 'qwen-review-mock',
    content,
    stop_reason: 'tool' in reply ? 'tool_use' : 'end_turn',
    stop_sequence: null,
    usage: {
      input_tokens: 0,
      output_tokens: 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    },
  };
}

/**
 * Anthropic puts the system prompt in a top-level `system`, not in `messages`.
 * A responder that branches on prompt text would never see it otherwise —
 * and "the system prompt says verifier" is how 20% of the corpus classified
 * its requests.
 */
// Anthropic はシステムプロンプトを messages の外の最上位 system に置く。
// それも取り出さなければ、プロンプトで分岐する応答関数が内容を認識できない。
// 調査したモックの20%は、システムプロンプトが検証者を示すかで分類していた。
export function anthropicText(body: Record<string, unknown> | null): string {
  const sys = body?.['system'];
  const sysText =
    typeof sys === 'string'
      ? sys
      : Array.isArray(sys)
        ? sys.map((b) => String((b as { text?: unknown })?.text ?? '')).join('')
        : '';
  const rest = messagesText(body);
  return sysText && rest ? `${sysText}\n${rest}` : sysText || rest;
}

export interface MockProviderArgs {
  /** Module exporting `respond(req): MockReply`. Absent → a fixed greeting. */
  // respond(req) から MockReply を返す関数をエクスポートするモジュール。
  // 省略時は固定のあいさつを返す。
  responder?: string;
  /** Where the JSONL request record goes. */
  // リクエストを記録する JSONL の出力先。
  log: string;
  out?: string;
  /** Seconds to serve before shutting down on its own. */
  // 自動で停止するまで待ち受ける秒数。
  ttl: number;
}

// 【補足】--responder 未指定時の既定応答（常に 'ok' というテキスト）。
const DEFAULT_REPLY: MockReply = { text: 'ok' };

// 【補足】モックサーバーを起動し、レポートと停止関数 close を返す。
// respondOverride はテスト（mock-provider.test.ts）がモジュールファイルを介さず応答関数を直接注入するための引数。
// 処理の流れ:
//   1. 応答関数の決定（override → --responder モジュールの respond / default エクスポート → 既定応答）
//      モジュールは動的 import（ESM の import()）で実行時に読み込む。Java のクラスローダーでの動的ロードに相当。
//   2. ログファイルを空にして作成し、採番カウンタ n を 0 に初期化
//   3. HTTP サーバーを作成（各リクエストはイベントコールバックで処理）
//   4. 127.0.0.1 のポート 0 で listen し、OS が割り当てたポートを返す
// ttl による自動停止はここではなく、mockProviderCommand の handler 側で行う。
export async function startMockProvider(
  args: MockProviderArgs,
  respondOverride?: Responder,
): Promise<{ report: MockProviderReport; close: () => Promise<void> }> {
  let respond: Responder = respondOverride ?? (() => DEFAULT_REPLY);
  if (!respondOverride && args.responder) {
    const mod = (await import(pathToFileURL(resolve(args.responder)).href)) as {
      respond?: Responder;
      default?: Responder;
    };
    const fn = mod.respond ?? mod.default;
    if (typeof fn !== 'function') {
      throw new Error(
        `mock-provider: ${args.responder} exports no \`respond\` function — a responder module must export \`respond(req)\` (or a default export of the same shape)`,
      );
    }
    respond = fn;
  }

  const logPath = resolve(args.log);
  mkdirSync(dirname(logPath), { recursive: true });
  writeFileSync(logPath, '');
  let n = 0;
  const record = (entry: Record<string, unknown>) =>
    appendFileSync(logPath, `${JSON.stringify(entry)}\n`);

  // 【補足】Node.js の HTTP サーバーはリクエスト本文をストリームとして少しずつ渡す。
  // 'data' イベントでチャンクを溜め（上限超過なら破棄して tooBig を立てる）、'end' イベントで本文全体を処理する。
  // 1 リクエストの処理順: 413 判定 → JSON 解析 → 採番の要否（willAsk）と wire 判定 → 400 拒否判定
  //   → /v1/models への固定応答 → 応答関数の呼び出しと検証（失敗は 500）→ 記録 → 形式別の送信。
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const parts: Buffer[] = [];
    let size = 0;
    let tooBig = false;
    req.on('data', (d: Buffer) => {
      size += d.length;
      if (size > BODY_MAX_BYTES) {
        tooBig = true;
        parts.length = 0;
        return;
      }
      parts.push(d);
    });
    req.on('end', () => {
      if (tooBig) {
        appendFileSync(
          logPath,
          `${JSON.stringify({ t: Date.now(), method: req.method, path: req.url, refused: 'body-too-large', bytes: size })}\n`,
        );
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: `request body exceeded ${BODY_MAX_BYTES} bytes; refused rather than truncated, because a truncated body is a different request`,
          }),
        );
        return;
      }
      // 【補足】イベントコールバック内で await を使うため、即時実行の async 関数で包む。
      // `void` は「返り値の Promise を意図的に待たない」ことを示し、未処理 Promise の lint 警告を抑える。
      void (async () => {
        const raw = Buffer.concat(parts).toString('utf8');
        let body: Record<string, unknown> | null = null;
        try {
          body = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
        } catch {
          body = null;
        }
        const path = req.url ?? '/';
        const isModels = path.startsWith('/v1/models');
        // A number is spent only when the responder is actually asked. Round 1
        // stopped `/v1/models` from taking one; round 5 found the other two
        // ways it still could. Measured across one mixed run: `[1, 2, 2, 3, 4,
        // 5]` — the models call REUSED the previous request's number (it has
        // none of its own), and a refused `/v1/embeddings` incremented to 5. A
        // responder keyed on its Nth call reads that sequence and fires late.
        // 応答関数を呼んだときだけ番号を消費する。
        // 第1ラウンドで /v1/models が番号を取らないようにしたが、第5ラウンドで残る2つの経路が見つかった。
        // ある混在実行では番号列が 1, 2, 2, 3, 4, 5 となった。独自の番号を持たないモデル一覧が直前の番号を再利用し、拒否した /v1/embeddings の要求で5まで進んだ。
        // N 回目の呼び出しで分岐する応答関数はこの番号列を読み、意図より遅れて発動してしまう。
        const chat =
          path.includes('/chat/completions') || path.includes('/v1/messages');
        const willAsk =
          !isModels &&
          chat &&
          (req.method ?? 'GET') === 'POST' &&
          body !== null;
        // The wire is decided by the path the product dialled, not by a flag:
        // whichever endpoint it chose is the one it can parse back.
        // 通信プロトコルはフラグで指定せず、製品が接続したパスで決める。
        // 製品が選んだのが、応答を解釈できるプロトコルだから。
        const wire: MockWire = path.includes('/v1/messages')
          ? 'anthropic'
          : 'openai';
        if (willAsk) n += 1;
        const mreq: MockRequest = {
          method: req.method ?? 'GET',
          path,
          body,
          wire,
          text: wire === 'anthropic' ? anthropicText(body) : messagesText(body),
          stream: body?.['stream'] === true,
          // Null for anything the responder was never asked about, so the
          // record cannot be read as "the responder saw this".
          // 応答関数を呼んでいないリクエストには null を記録し、応答関数が受け取ったように見えないようにする。
          n: willAsk ? n : null,
        };

        // Only the two chat endpoints, and only by POST with a JSON body.
        // Measured: a call to `/v1/embeddings`, a GET, a non-JSON body and an
        // EMPTY body each got back a plausible 200 completion — so a product
        // that dialled the wrong endpoint, used the wrong method, or sent a
        // broken payload looked like it was working. That is the mock hiding
        // the very defect the review is looking for, which is worse than any
        // answer it could give.
        // 対象は2つのチャット用エンドポイントへの、JSON 本文を持つ POST のみ。
        // 以前は embeddings への要求、GET、非 JSON や空の本文にも成功したような200の補完結果が返り、接続先・メソッド・ペイロードを誤った製品が正常に見えた。
        // モックがレビュー対象の欠陥を隠さないようにする。
        if (!isModels) {
          const why = !chat
            ? `this mock serves /v1/chat/completions and /v1/messages only; ${path} is not one of them`
            : mreq.method !== 'POST'
              ? `${mreq.method} is not how either chat endpoint is called; use POST`
              : body === null
                ? 'the request body was empty or not JSON, so there is nothing to answer'
                : null;
          if (why) {
            record({ t: Date.now(), ...forRecordReq(mreq), refused: why });
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: why }));
            return;
          }
        }

        if (isModels) {
          record({ t: Date.now(), ...forRecordReq(mreq), reply: 'models' });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              object: 'list',
              data: [{ id: 'qwen-review-mock', object: 'model' }],
            }),
          );
          return;
        }

        let reply: MockReply;
        try {
          reply = await respond(mreq as RespondedRequest);
          const problem = replyProblem(reply);
          if (problem) throw new Error(problem);
        } catch (err) {
          // A responder that throws is the caller's bug, and hiding it behind a
          // 200 would make the drive look like a product failure.
          // 応答関数の例外は呼び出し元の不具合。
          // 200で隠すと drive の結果が製品の失敗に見えてしまう。
          reply = {
            status: 500,
            body: { error: String((err as Error).message) },
          };
        }
        record({ t: Date.now(), ...forRecordReq(mreq), reply });

        if ('status' in reply) {
          res.writeHead(reply.status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(reply.body ?? {}));
          return;
        }
        // 【補足】ここから先は正常応答。リクエストの stream フラグと wire で 4 通りに分かれる:
        // ストリームなし → JSON 1 個（anthropicMessage / completionFor）、
        // ストリームあり → text/event-stream で SSE を送る（anthropicStream / chunksFor + [DONE]）。
        if (!mreq.stream) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify(
              wire === 'anthropic'
                ? anthropicMessage(reply)
                : completionFor(reply),
            ),
          );
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        if (wire === 'anthropic') {
          // Ends on `message_stop`. No `[DONE]` — that is OpenAI's terminator,
          // and a client waiting for one would hang on this stream.
          // message_stop で終了する。
          // OpenAI の終端 [DONE] は付けず、そちらを待つクライアントはこのストリームでは終了できない。
          res.write(anthropicStream(reply));
        } else {
          for (const c of chunksFor(reply)) res.write(enc(c));
          res.write('data: [DONE]\n\n');
        }
        res.end();
      })();
    });
  });

  // Port 0: the OS picks, and this reports what it picked. 67 of 94 mocks read
  // a port from an env var instead — a number the caller chose and hoped was
  // free, which is a collision waiting for the second review on the machine.
  // ポート0で OS に空きポートを選ばせ、割り当てを報告する。
  // 以前のモック94個中67個は呼び出し元が環境変数で選んだ番号に頼ったため、同一マシンの2つ目のレビューと衝突する可能性があった。
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  return {
    report: {
      port,
      baseUrl: `http://127.0.0.1:${port}/v1`,
      logPath,
      note: `mock provider on port ${port}; every request is appended to ${logPath} as JSONL — diff those between two trees and the difference is evidence`,
    },
    close: () =>
      new Promise<void>((ok) => {
        server.close(() => ok());
      }),
  };
}

// 【補足】yargs のコマンド定義。handler は「起動 → レポート出力 → ttl 秒待機 → close()」の順で動き、
// ttl が尽きるまでプロセスは終了しない（エージェントはバックグラウンドで起動して使う想定）。
export const mockProviderCommand: CommandModule = {
  command: 'mock-provider',
  describe:
    'Serve OpenAI (/v1/chat/completions) and Anthropic (/v1/messages) endpoints for the review to drive the real product against, recording every request as JSONL — the protocol is provided, the answers are yours; for any other kind of upstream, start it yourself and use `drive`',
  builder: (yargs) =>
    yargs
      .option('responder', {
        type: 'string',
        describe:
          'Module exporting `respond(req)` returning {text} | {tool,args} | {status,body}',
      })
      .option('log', {
        type: 'string',
        demandOption: true,
        describe: 'Where to append the JSONL request record',
      })
      .option('ttl', {
        type: 'number',
        default: 600,
        describe: 'Seconds to serve before shutting down on its own',
      })
      .option('out', {
        type: 'string',
        describe: 'Write the JSON report here',
      }),
  // `async`, and the returned promise is what keeps the process alive. A
  // fire-and-forget `void (async () => …)()` here produced a command that
  // printed nothing at all and exited: yargs returned, node found no pending
  // work it could see, and the server it had just bound went with it. Measured
  // — both streams empty, exit 0, a mock that was never reachable.
  // async 関数が返す Promise によりプロセスが動き続ける。
  // 以前は非同期処理の完了を待たずに返したため、yargs が終わると Node が保留処理なしとみなし、待ち受けを始めたサーバーごと終了した。
  // 実測で標準出力・標準エラーは空、終了コード0でモックに一度も接続できなかった。
  handler: async (argv) => {
    try {
      const args = argv as unknown as MockProviderArgs;
      const { report, close } = await startMockProvider(args);
      if (args.out) {
        mkdirSync(dirname(resolve(args.out)), { recursive: true });
        writeFileSync(resolve(args.out), JSON.stringify(report, null, 2));
      }
      writeStdoutLine(JSON.stringify(report, null, 2));
      writeStderrLine(`mock-provider: ${report.note}`);
      // A serving process needs an end, or a review that forgets to kill it
      // leaves it holding a port until the machine reboots. This await is also
      // what holds the process open while it serves.
      // 待ち受けるプロセスに終了条件を設け、レビュー側が終了処理を忘れても再起動までポートを占有し続けないようにする。
      // この await は待ち受け中のプロセスを維持する役割も持つ。
      await new Promise<void>((done) => {
        setTimeout(done, Math.max(1, args.ttl) * 1000);
      });
      await close();
    } catch (err) {
      writeStderrLine((err as Error).message);
      process.exitCode = 1;
    }
  },
};
