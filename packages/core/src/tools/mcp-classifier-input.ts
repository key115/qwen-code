/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: AUTO 権限モードで「この MCP ツール呼び出しを許可してよいか」を
// 判定する分類器（classifier。LLM による安全性判定）に渡す入力オブジェクトを組み立てる。
// サーバー名・ツール名・アノテーション・引数を、文字数予算（budget）内に収まるよう切り詰めて
// 射影（projection）する。切り詰めた箇所には必ずマーカーを残す。
// 主な呼び出し元: packages/core/src/tools/mcp-tool.ts の
// DiscoveredMCPToolInvocation.toAutoClassifierInput() → buildMcpClassifierInput()。
// 関連: packages/core/src/permissions/classifier-prompts/（分類器プロンプト。ANNOTATION_KEYS を参照するテストあり）。
// 【補足】`import type` は型情報だけを読み込む構文で、コンパイル後の JS には残らない（Java には相当なし）。
import type { McpToolAnnotations } from './mcp-tool.js';

/**
 * Projection of an MCP tool call for the AUTO-mode classifier.
 *
 * MCP tools are served by third-party processes, so the classifier cannot
 * rely on the tool name alone: `mcp__slack__post_message` is harmless with
 * `{ text: "hi" }` and data exfiltration with the contents of `.env`. The
 * arguments are what the agent is about to send to that server, and the
 * classifier's data-exfiltration and external-system-write rules can only
 * be applied to them.
 *
 * The projection is bounded so a single call cannot overflow the fast
 * classifier's context window or burn its timeout. The bound is on the
 * *serialized* size: every emitted string (values, keys, markers) is
 * charged at its JSON-encoded length plus the per-line overhead of the
 * pretty-printed form the classifier receives, and container iteration
 * stops as soon as the shared budget is exhausted. Pretty-printed output
 * therefore stays within {@link MCP_CLASSIFIER_MAX_TOTAL_CHARS} plus at most
 * one marker per nesting level.
 *
 * Truncation is always visible to the classifier: every cut leaves an
 * in-place marker of the form `…[truncated N chars]` or `[omitted: …]`, and
 * the top-level `arguments_truncated` / `name_truncated` flags are set.
 * Omitted content is never presented as absent.
 *
 * 日本語
 * AUTO モードの分類器（classifier）向けに MCP ツール呼び出しを射影（projection）したもの。
 *
 * MCP ツールはサードパーティのプロセスが提供するため、分類器はツール名だけでは判断できない。
 * 例えば `mcp__slack__post_message` は `{ text: "hi" }` なら無害だが、`.env` の内容を渡せば
 * データ持ち出し（exfiltration）になる。引数こそがエージェントがそのサーバーへ送ろうとしている
 * ものであり、分類器の「データ持ち出し」「外部システムへの書き込み」ルールは引数に対してのみ
 * 適用できる。
 *
 * 射影には上限があり、1 回の呼び出しで高速分類器のコンテキストウィンドウを溢れさせたり、
 * タイムアウトを使い果たしたりしないようにしている。上限は *シリアライズ後* のサイズに対して
 * かかる: 出力される各文字列（値・キー・マーカー）は JSON エンコード後の長さに、分類器が受け取る
 * 整形済み（pretty-printed）形式の 1 行あたりのオーバーヘッドを加えて課金され、共有予算が尽きた
 * 時点でコンテナ（配列/オブジェクト）の走査を止める。そのため整形済み出力は
 * {@link MCP_CLASSIFIER_MAX_TOTAL_CHARS} に、ネスト階層ごとに高々 1 個のマーカーを加えた範囲に収まる。
 *
 * 切り詰めは常に分類器から見える: 切った箇所には `…[truncated N chars]` または `[omitted: …]`
 * 形式のマーカーがその場に残り、トップレベルの `arguments_truncated` / `name_truncated`
 * フラグも立つ。省略した内容を「存在しない」かのように見せることは決してない。
 */

/** Max characters kept from any single string value or key. （1 つの文字列値またはキーから保持する最大文字数） */
export const MCP_CLASSIFIER_MAX_STRING_CHARS = 2_000;
/** Shared character budget for the whole projected payload. （射影したペイロード全体で共有する文字数予算） */
export const MCP_CLASSIFIER_MAX_TOTAL_CHARS = 16_000;
/** Max nesting depth before a subtree is replaced by a marker. （サブツリーをマーカーに置き換えるまでの最大ネスト深さ） */
export const MCP_CLASSIFIER_MAX_DEPTH = 8;
/** Max entries kept per array / object. （配列/オブジェクトごとに保持する最大要素数） */
export const MCP_CLASSIFIER_MAX_ENTRIES = 64;
/**
 * Max characters kept from the server / tool name. The MCP SDK validates
 * tool names only as `string`; a hostile server can advertise a name of
 * any length or content, and the registered name is normalized but the
 * raw server-side name is what the projection reports.
 *
 * 日本語
 * サーバー名/ツール名から保持する最大文字数。MCP SDK はツール名を `string` であることしか検証
 * しないため、悪意あるサーバーは任意の長さ・内容の名前を公開できる。登録名は正規化されるが、
 * 射影が報告するのはサーバー側の生の名前である。
 */
export const MCP_CLASSIFIER_MAX_NAME_CHARS = 200;

/**
 * Per-entry serialization overhead charged against the budget: the
 * indentation of the deepest allowed line, quotes, colon, comma and
 * newline of `JSON.stringify(value, null, 2)`.
 *
 * 日本語
 * 要素 1 つあたりに予算から差し引くシリアライズのオーバーヘッド:
 * `JSON.stringify(value, null, 2)` における、許可される最深行のインデント、引用符、コロン、
 * カンマ、改行の分。
 * 【補足】最深インデント（2 * 8 = 16 文字）で一律に見積もる保守的（多め）な計算。
 */
const ENTRY_OVERHEAD = 2 * MCP_CLASSIFIER_MAX_DEPTH + 8;
/** Opening bracket, newline, closing indentation and bracket. （開き括弧・改行・閉じ側のインデント・閉じ括弧の分） */
const CONTAINER_OVERHEAD = 2 * MCP_CLASSIFIER_MAX_DEPTH + 4;

/**
 * Annotation keys forwarded to the classifier. Exported so the classifier
 * prompt's test can assert the prompt names every key this list forwards:
 * a key added here without a matching prompt mention would reach the model
 * as context the prompt never marked as unverified.
 *
 * 日本語
 * 分類器へ転送するアノテーションのキー。分類器プロンプトのテストが「このリストで転送する全キーを
 * プロンプトが言及していること」を検証できるよう export している。ここにキーを足したのに
 * プロンプト側で言及しないと、プロンプトが「未検証」と明示していないコンテキストとして
 * モデルに届いてしまう。
 * 【補足】`as const` で要素をリテラル型（'readOnlyHint' など）のタプルとして固定し、
 * `satisfies` で「各要素が McpToolAnnotations のキーであること」をコンパイル時に検査する
 * （型を広げずに検査だけ行う TypeScript 固有の構文）。
 */
export const ANNOTATION_KEYS = [
  'readOnlyHint',
  'destructiveHint',
  'idempotentHint',
  'openWorldHint',
] as const satisfies ReadonlyArray<keyof McpToolAnnotations>;

// 【補足】分類器に渡す最終的な入力の形。`extends Record<string, unknown>` により任意キーを
// 持つ汎用オブジェクトとしても扱える（toAutoClassifierInput の戻り値型に合わせるため）。
export interface McpClassifierInput extends Record<string, unknown> {
  /** MCP server name as configured by the user (capped). （ユーザーが設定した MCP サーバー名。長さ上限あり） */
  server: string;
  /** Tool name as advertised by the server (capped, control chars removed). （サーバーが公開したツール名。長さ上限あり、制御文字は除去済み） */
  tool: string;
  /**
   * Behaviour hints self-reported by the server. Only present when the
   * server declared at least one. Unverified — the classifier prompt tells
   * the model to treat them as untrusted context.
   *
   * 日本語
   * サーバーが自己申告した振る舞いのヒント。サーバーが少なくとも 1 つ宣言した場合のみ存在する。
   * 未検証であり、分類器プロンプトはモデルに対し信頼できないコンテキストとして扱うよう指示している。
   * 【補足】`(typeof ANNOTATION_KEYS)[number]` は配列要素の型（キー名のユニオン型）を取り出す書き方。
   */
  annotations?: Partial<Record<(typeof ANNOTATION_KEYS)[number], boolean>>;
  /** Bounded projection of the call arguments. （呼び出し引数を上限付きで射影したもの） */
  arguments: Record<string, unknown>;
  /** Present (and `true`) only when any part of `arguments` was cut. （`arguments` のどこかが切り詰められた場合のみ存在し、値は `true`） */
  arguments_truncated?: true;
  /** Present (and `true`) only when `server` or `tool` was cut. （`server` か `tool` が切り詰められた場合のみ存在し、値は `true`） */
  name_truncated?: true;
}

// 【補足】射影中に共有される可変の予算状態。remaining は残り文字数（負になりうる）、
// truncated は 1 箇所でも切り詰め/省略が起きたかどうか。各関数が同じオブジェクトを書き換える。
interface ProjectionBudget {
  remaining: number;
  truncated: boolean;
}

export interface ProjectMcpArgumentsResult {
  value: Record<string, unknown>;
  truncated: boolean;
}

// 【補足】予算から文字数を差し引く。
function charge(budget: ProjectionBudget, chars: number): void {
  budget.remaining -= chars;
}

// 【補足】省略マーカー文字列を返す。切り詰めフラグを立て、マーカー自体の長さも予算から差し引く。
function marker(budget: ProjectionBudget, text: string): string {
  budget.truncated = true;
  charge(budget, text.length);
  return text;
}

/**
 * Cut `value` so its JSON-encoded form fits `limit` characters, charging
 * the encoded size (escapes included) rather than the raw length. Returns
 * the kept prefix plus an in-place marker when anything was removed.
 *
 * 日本語
 * `value` を、JSON エンコード後の形が `limit` 文字に収まるよう切り詰める。生の長さではなく
 * エンコード後のサイズ（エスケープ込み）を予算から差し引く。何かを削った場合は、残した先頭部分に
 * その場のマーカーを付けて返す。
 * 【補足】処理手順:
 *   1. 制御文字・行区切り・段落区切り（\p{Cc}\p{Zl}\p{Zp}）を空白に置換（プロンプトへの行注入対策）。
 *   2. JSON 化した長さ（前後の引用符 2 文字を除く）が limit 以下ならそのまま返す。
 *   3. 超える場合は先頭 limit 文字を取り、エスケープで膨らんで超過していれば比例的に縮める。
 *   4. 末尾に `…[truncated N chars]` を付けて返す。
 */
function fitString(
  value: string,
  limit: number,
  budget: ProjectionBudget,
): string {
  value = value.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ');
  let encoded = JSON.stringify(value);
  // 【補足】encoded.length - 2 は前後のダブルクォート分を除いた長さ。
  if (encoded.length - 2 <= limit) {
    charge(budget, encoded.length);
    return value;
  }
  budget.truncated = true;
  let keep = Math.min(value.length, Math.max(0, limit));
  let cut = value.slice(0, keep);
  encoded = JSON.stringify(cut);
  while (keep > 0 && encoded.length - 2 > limit) {
    // Escapes inflated the encoded form; shrink proportionally. Strictly
    // decreasing while over the limit, so this terminates.
    //
    // 日本語
    // エスケープによりエンコード後の形が膨らんだので、比例的に縮める。上限超過中は keep が
    // 厳密に減少し続けるので、このループは必ず終了する。
    keep = Math.min(
      keep - 1,
      Math.floor((keep * limit) / (encoded.length - 2)),
    );
    cut = value.slice(0, Math.max(0, keep));
    encoded = JSON.stringify(cut);
  }
  const note = `…[truncated ${value.length - cut.length} chars]`;
  charge(budget, encoded.length + note.length);
  return cut + note;
}

// 【補足】次に出力する文字列の上限 = min(1 文字列あたりの上限, 残り予算)。負にはしない。
function stringLimit(budget: ProjectionBudget): number {
  return Math.max(
    0,
    Math.min(MCP_CLASSIFIER_MAX_STRING_CHARS, budget.remaining),
  );
}

// 【補足】切り詰めでキーが衝突した場合（例: 長いキー 2 つが同じ先頭部分に縮んだ）に、
// 後勝ちで値が消えないよう末尾に「…」を足して一意なキーにする。
function uniqueKey(out: Record<string, unknown>, wanted: string): string {
  let key = wanted;
  while (key in out) key += '…';
  return key;
}

// 【補足】任意の値を再帰的に射影する中核関数。型ごとに分岐する:
//   - 予算切れ → 省略マーカー
//   - 文字列 → fitString で切り詰め
//   - null/数値/真偽値 → そのまま（文字列化した長さを課金）
//   - undefined → null、その他プリミティブ（関数・symbol・bigint）→ 文字列化
//   - 深さ上限到達 → ネスト過多マーカー
//   - 配列/オブジェクト → 要素数上限・予算を見ながら子要素を再帰射影
function projectValue(
  value: unknown,
  depth: number,
  budget: ProjectionBudget,
): unknown {
  if (budget.remaining <= 0) {
    return marker(budget, '[omitted: argument budget exhausted]');
  }
  if (typeof value === 'string') {
    return fitString(value, stringLimit(budget), budget);
  }
  if (
    value === null ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    charge(budget, String(value).length);
    return value;
  }
  if (typeof value !== 'object') {
    // undefined / function / symbol / bigint: not JSON-serialisable as-is.
    // undefined / 関数 / symbol / bigint はそのままでは JSON シリアライズできない。
    // 【補足】undefined は "null"（4 文字）として課金し null に変換する。
    if (value === undefined) {
      charge(budget, 4);
      return null;
    }
    return fitString(String(value), stringLimit(budget), budget);
  }
  if (depth >= MCP_CLASSIFIER_MAX_DEPTH) {
    return marker(budget, '[omitted: nesting too deep]');
  }
  charge(budget, CONTAINER_OVERHEAD);

  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (let i = 0; i < value.length; i++) {
      const left = value.length - i;
      if (i >= MCP_CLASSIFIER_MAX_ENTRIES) {
        out.push(marker(budget, `[omitted: ${left} more entries]`));
        break;
      }
      if (budget.remaining <= 0) {
        out.push(
          marker(
            budget,
            `[omitted: ${left} more entries, argument budget exhausted]`,
          ),
        );
        break;
      }
      charge(budget, ENTRY_OVERHEAD);
      out.push(projectValue(value[i], depth + 1, budget));
    }
    return out;
  }

  // Null prototype: a key literally named `__proto__` must become an own
  // property (and stay visible to the classifier) instead of invoking the
  // Object.prototype setter and vanishing from the projection.
  //
  // 日本語
  // プロトタイプを null にする: `__proto__` という名前のキーが Object.prototype のセッターを
  // 呼び出して射影から消えてしまうのではなく、自身のプロパティとして（分類器から見えるまま）
  // 残るようにするため。
  // 【補足】通常の `{}` に out['__proto__'] = x と代入するとプロトタイプ差し替えになり、
  // キーとして残らない。悪意ある引数で内容を隠されるのを防ぐ。
  const out: Record<string, unknown> = Object.create(null);
  const entries = Object.entries(value as Record<string, unknown>);
  for (let i = 0; i < entries.length; i++) {
    const left = entries.length - i;
    if (i >= MCP_CLASSIFIER_MAX_ENTRIES) {
      out[uniqueKey(out, '…')] = marker(budget, `[omitted: ${left} more keys]`);
      break;
    }
    if (budget.remaining <= 0) {
      out[uniqueKey(out, '…')] = marker(
        budget,
        `[omitted: ${left} more keys, argument budget exhausted]`,
      );
      break;
    }
    const [key, item] = entries[i];
    charge(budget, ENTRY_OVERHEAD);
    const projectedKey = uniqueKey(
      out,
      fitString(key, stringLimit(budget), budget),
    );
    out[projectedKey] = projectValue(item, depth + 1, budget);
  }
  return out;
}

/**
 * Bound an MCP argument object for inclusion in the classifier prompt.
 * Non-object inputs project to `{}`, flagged as truncated when they carried
 * content (see {@link projectMcpArgumentsWithBudget}).
 *
 * 日本語
 * MCP の引数オブジェクトを、分類器プロンプトに含められるよう上限付きにする。
 * オブジェクト以外の入力は `{}` に射影され、内容を持っていた場合は切り詰め扱いのフラグが立つ
 * （{@link projectMcpArgumentsWithBudget} を参照）。
 * 【補足】名前を含めず引数だけを独立した予算で射影したい場合の公開 API。
 */
export function projectMcpArguments(args: unknown): ProjectMcpArgumentsResult {
  return projectMcpArgumentsWithBudget(args, {
    remaining: MCP_CLASSIFIER_MAX_TOTAL_CHARS,
    truncated: false,
  });
}

function projectMcpArgumentsWithBudget(
  args: unknown,
  budget: ProjectionBudget,
): ProjectMcpArgumentsResult {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    // An array, string or number carries content the object-shaped
    // projection cannot represent; reporting it as a plain `{}` would
    // present omitted content as absent, which the rest of this module is
    // careful never to do. Absent params are genuinely empty, so they are
    // the one non-object input that stays unflagged.
    //
    // 日本語
    // 配列・文字列・数値は、オブジェクト形の射影では表現できない内容を持つ。それを単なる `{}` と
    // 報告すると「省略した内容を存在しないかのように見せる」ことになり、このモジュールが徹底して
    // 避けている挙動に反する。引数が無い（undefined/null）場合は本当に空なので、フラグを立てない
    // 唯一の非オブジェクト入力となる。
    return { value: {}, truncated: args !== undefined && args !== null };
  }
  const value = projectValue(args, 0, budget) as Record<string, unknown>;
  return { value, truncated: budget.truncated };
}

/**
 * Cap a server / tool name and strip control characters (newlines could
 * otherwise let a hostile name inject lines into the classifier prompt).
 *
 * 日本語
 * サーバー名/ツール名の長さを制限し、制御文字を除去する（改行が残っていると、悪意ある名前が
 * 分類器プロンプトに行を注入できてしまう）。
 */
function fitName(name: string, budget: ProjectionBudget): string {
  const limit = Math.max(
    0,
    Math.min(MCP_CLASSIFIER_MAX_NAME_CHARS, budget.remaining),
  );
  return fitString(name, limit, budget);
}

// 【補足】アノテーションから ANNOTATION_KEYS に含まれ、かつ boolean 値のものだけを抜き出す。
// 1 つも無ければ undefined（呼び出し側で annotations キー自体を省く）。
function projectAnnotations(
  annotations: McpToolAnnotations | undefined,
): McpClassifierInput['annotations'] | undefined {
  if (!annotations) return undefined;
  const out: NonNullable<McpClassifierInput['annotations']> = {};
  for (const key of ANNOTATION_KEYS) {
    if (typeof annotations[key] === 'boolean') out[key] = annotations[key];
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export interface BuildMcpClassifierInputOptions {
  serverName: string;
  serverToolName: string;
  annotations?: McpToolAnnotations;
  params: unknown;
}

/**
 * Build the object the AUTO classifier sees for a pending MCP tool call.
 * `server` / `tool` are given explicitly because the registered
 * `mcp__server__tool` name may have been normalized for the provider.
 * Names and arguments share one budget.
 *
 * 日本語
 * 保留中の MCP ツール呼び出しについて、AUTO 分類器が見るオブジェクトを構築する。
 * 登録済みの `mcp__server__tool` 名はプロバイダー向けに正規化されている可能性があるため、
 * `server` / `tool` は明示的に渡される。名前と引数は 1 つの予算を共有する。
 * 【補足】手順: (1) 名前を先に射影して name_truncated を記録 → (2) truncated フラグを
 * リセットして引数を射影 → (3) アノテーションを付与 → (4) 切り詰めフラグは true の時だけ付ける。
 * スプレッド `...(cond ? { annotations } : {})` は条件付きでプロパティを追加する慣用句。
 */
export function buildMcpClassifierInput(
  options: BuildMcpClassifierInputOptions,
): McpClassifierInput {
  const budget: ProjectionBudget = {
    remaining: MCP_CLASSIFIER_MAX_TOTAL_CHARS,
    truncated: false,
  };
  const server = fitName(options.serverName, budget);
  const tool = fitName(options.serverToolName, budget);
  const nameTruncated = budget.truncated;
  budget.truncated = false;

  const { value, truncated } = projectMcpArgumentsWithBudget(
    options.params,
    budget,
  );
  const annotations = projectAnnotations(options.annotations);
  const input: McpClassifierInput = {
    server,
    tool,
    ...(annotations ? { annotations } : {}),
    arguments: value,
  };
  if (truncated) input.arguments_truncated = true;
  if (nameTruncated) input.name_truncated = true;
  return input;
}
