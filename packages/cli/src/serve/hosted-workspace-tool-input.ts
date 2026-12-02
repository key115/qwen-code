/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The argument check for `todo_write`, declared by `files/3` and `shell/1`.
// Admission rejects malformed shapes before durable work, so the refusal
// stays model-correctable. Core's todo validation enforces list-level rules when
// the Harness persists Session todos; this does not require a Runtime call.
//
// 日本語
// `files/3` と `shell/1` が宣言する `todo_write` の引数チェック。受理（admission）は耐久的な処理の前に
// 不正な形を拒否するので、その拒否はモデルが修正可能なまま保たれる。Harness がセッションの todo を
// 永続化するときには core の todo 検証がリスト全体のルールを適用する。こちらは Runtime 呼び出しを必要としない。
// 【注意: 実装との差異】hosted-workspace-tool-turn.ts の declaresTodoTool() では、`files/3`・`shell/1` に
// 加えて `files/4`・`shell/3`・`shell/4` も todo_write を宣言する（後続の版が引き継いでいる）。
//
// 【補足】このファイルの役割: Hosted セッションの `todo_write` ツール呼び出し引数を、項目単位の形
// （キー・id・content・status・blockedBy）とリストのサイズ（件数・シリアライズ後のバイト数）について
// 検証する。エラーは例外ではなく戻り値の error 文字列で返し、モデルに「引数を直して再試行」と伝える。
// 主な呼び出し元: hosted-workspace-tool-turn.ts（モデルのツール呼び出し処理）、
// hosted-todo-session.ts（todo の書き込み・マージ）、hosted-tool-progress.ts（ツール応答の todo 表示）。

// 【補足】許可される todo の状態。Set は Java の HashSet に相当。
const TODO_STATUSES = new Set(['pending', 'in_progress', 'completed']);

// 【補足】todo id の最大長（UTF-16 コード単位）。core 側の `todo.id.length > 500` と揃えている。
const TODO_ID_MAX_LENGTH = 500;

/**
 * The most items one call may carry, and the longest single `content`.
 * Both are declared on the tool as well, so the model sees the same limits
 * the admission check enforces.
 *
 * 日本語
 * 1 回の呼び出しで送れる最大項目数と、1 つの `content` の最大長。どちらもツール宣言にも記載されるので、
 * モデルは受理チェックが課すのと同じ上限を目にする。
 */
export const HOSTED_TODO_MAX_ITEMS = 64;
export const HOSTED_TODO_CONTENT_MAX_CHARS = 1000;
/** The most dependencies one item may name. （1 項目が指定できる依存先（blockedBy）の最大数） */
export const HOSTED_TODO_MAX_DEPENDENCIES = 32;
/**
 * The serialized-size ceiling for one incoming list. It keeps an admitted call
 * inside the store's encoded-input limit, so the refusal happens before
 * acquisition. The durable writer applies the same bound after preserving
 * dependencies.
 *
 * 日本語
 * 受信した 1 リストのシリアライズ後サイズの上限。受理された呼び出しをストアのエンコード済み入力上限内に
 * 収めるため、拒否はリソース獲得（acquisition）より前に起こる。耐久ライター（durable writer）も依存関係を
 * 保持した後で同じ上限を適用する。
 */
export const HOSTED_TODO_MAX_SERIALIZED_BYTES = 16 * 1024;

// 【補足】チェック結果。input は（必要なら正規化済みの）引数、error があれば拒否理由で、
// モデルにそのまま返されるメッセージになる。error が undefined なら受理。
export interface HostedToolInputCheck {
  input: Record<string, unknown>;
  error?: string;
}

/**
 * Checks a `todo_write` call. Every item's shape and the list's size are
 * checked here; the list-level rules — duplicate ids, duplicate `blockedBy`
 * references and a dependency cycle — stay with the tool, which reports them
 * with its own message.
 *
 * 日本語
 * `todo_write` 呼び出しをチェックする。各項目の形とリストのサイズはここで確認する。リスト全体のルール
 * （id の重複、`blockedBy` 参照の重複、依存関係の循環）はツール側に任せ、ツールが独自のメッセージで報告する。
 * 【補足】チェック手順:
 * 1. `todos` 以外のキーがあれば拒否、`todos` が配列でなければ拒否、件数が 64 超なら拒否
 * 2. 各項目について: オブジェクトであること／許可キーのみ／id・content・status・blockedBy の形と上限
 * 3. blockedBy が null の項目は「省略」とみなし、キーを取り除いた新しいオブジェクトに置き換える
 * 4. 最終リストの JSON バイト数が 16 KiB 超なら拒否
 * 5. null を取り除いた場合だけ todos を差し替えた input を返す
 */
export function checkHostedTodoWriteInput(
  args: Record<string, unknown>,
): HostedToolInputCheck {
  // 【補足】スプレッド構文 `{ ...args }` による浅いコピー（shallow copy）。todos 配列自体は共有される。
  const input: Record<string, unknown> = { ...args };
  const unsupported = Object.keys(args).find((key) => key !== 'todos');
  if (unsupported !== undefined)
    return {
      input,
      error: `Hosted todo_write received unsupported argument ${JSON.stringify(unsupported)}. Correct the arguments and retry.`,
    };
  const todos = args['todos'];
  if (!Array.isArray(todos))
    return {
      input,
      error:
        'Hosted todo_write requires a todos array. Correct the arguments and retry.',
    };
  if (todos.length > HOSTED_TODO_MAX_ITEMS)
    return {
      input,
      error: `Hosted todo_write accepts at most ${HOSTED_TODO_MAX_ITEMS} todos per call (received ${todos.length}). Send a shorter list and retry.`,
    };
  // 【補足】cleaned は null の blockedBy を取り除いた項目の配列。1 件でも取り除いたら
  // strippedNullDependency を true にし、最後に元の todos の代わりに cleaned を使う。
  const cleaned: Array<Record<string, unknown>> = [];
  let strippedNullDependency = false;
  for (const [index, todo] of todos.entries()) {
    if (!todo || typeof todo !== 'object' || Array.isArray(todo))
      return { input, error: todoItemError(index, 'an object') };
    const item = todo as Record<string, unknown>;
    const extra = Object.keys(item).find(
      (key) => !['id', 'content', 'status', 'blockedBy'].includes(key),
    );
    if (extra !== undefined)
      return {
        input,
        error: todoItemError(
          index,
          `no argument other than id, content, status and blockedBy (found ${JSON.stringify(extra)})`,
        ),
      };
    const id = item['id'];
    if (!isTodoId(id))
      return {
        input,
        error: todoItemError(
          index,
          `a nonempty id of at most ${TODO_ID_MAX_LENGTH} characters`,
        ),
      };
    const content = item['content'];
    if (typeof content !== 'string' || content.trim() === '')
      return { input, error: todoItemError(index, 'a nonempty content') };
    // The declaration advertises this ceiling as `maxLength`, which JSON Schema
    // counts in code points; `String.length` counts UTF-16 code units, so it
    // would refuse a schema-valid 1000-code-point string that carries astral
    // characters. The `id` ceiling stays in UTF-16 units because core's own
    // `todo.id.length > 500` counts that way.
    //
    // 日本語
    // ツール宣言はこの上限を `maxLength` として公表しており、JSON Schema はそれをコードポイント単位で数える。
    // `String.length` は UTF-16 コード単位で数えるため、サロゲートペアになる文字（絵文字など）を含む、
    // スキーマ上は有効な 1000 コードポイントの文字列を拒否してしまう。`id` の上限は UTF-16 単位のままにする。
    // core 自身の `todo.id.length > 500` がその単位で数えるため。
    // 【補足】`[...content]` は文字列をコードポイント単位の配列に展開する（Java の codePointCount に相当）。
    const contentChars = [...content].length;
    if (contentChars > HOSTED_TODO_CONTENT_MAX_CHARS)
      return {
        input,
        error: todoItemError(
          index,
          `content of at most ${HOSTED_TODO_CONTENT_MAX_CHARS} characters (received ${contentChars})`,
        ),
      };
    if (!TODO_STATUSES.has(item['status'] as string))
      return {
        input,
        error: todoItemError(
          index,
          'a status of pending, in_progress or completed',
        ),
      };
    const blockedBy = item['blockedBy'];
    // `null` is the omitted case, as the glob arm treats a null path: a hosted
    // refusal is batch-wide, so refusing it would drop every valid sibling
    // call. The key is removed by rebuilding the item, because `input` is a
    // shallow copy whose items are shared with `call.args`.
    //
    // 日本語
    // `null` は省略と同じ扱いにする（glob の分岐が null の path を扱うのと同様）。Hosted の拒否は
    // バッチ全体に及ぶので、これを拒否すると有効な兄弟呼び出しまですべて捨てられてしまう。キーは項目を
    // 作り直すことで取り除く。`input` は浅いコピーで、その項目は `call.args` と共有されているため
    // （元の項目から delete すると呼び出し元の引数まで書き換わってしまう）。
    if (
      blockedBy !== undefined &&
      blockedBy !== null &&
      (!Array.isArray(blockedBy) || !blockedBy.every(isTodoId))
    )
      return {
        input,
        error: todoItemError(
          index,
          `blockedBy as an array of ids, each at most ${TODO_ID_MAX_LENGTH} characters`,
        ),
      };
    if (
      Array.isArray(blockedBy) &&
      blockedBy.length > HOSTED_TODO_MAX_DEPENDENCIES
    )
      return {
        input,
        error: todoItemError(
          index,
          `blockedBy of at most ${HOSTED_TODO_MAX_DEPENDENCIES} ids (received ${blockedBy.length})`,
        ),
      };
    if (blockedBy === null) {
      const rest = { ...item };
      delete rest['blockedBy'];
      cleaned.push(rest);
      strippedNullDependency = true;
    } else {
      cleaned.push(item);
    }
  }
  // 【補足】サイズ判定は文字数ではなく UTF-8 のバイト数で行う（ストアの上限がバイト単位のため）。
  const list = strippedNullDependency ? cleaned : todos;
  const serializedBytes = Buffer.byteLength(JSON.stringify(list), 'utf8');
  if (serializedBytes > HOSTED_TODO_MAX_SERIALIZED_BYTES)
    return {
      input,
      error: `Hosted todo_write accepts a list of at most ${HOSTED_TODO_MAX_SERIALIZED_BYTES} serialized bytes (received ${serializedBytes}). Shorten the list and retry.`,
    };
  return strippedNullDependency
    ? { input: { ...input, todos: cleaned } }
    : { input };
}

// 【補足】空白のみでない、500 UTF-16 コード単位以下の文字列なら有効な todo id とみなす。
function isTodoId(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    value.trim() !== '' &&
    value.length <= TODO_ID_MAX_LENGTH
  );
}

// 【補足】項目単位のエラーメッセージを組み立てる。何番目の項目に何が期待されるかをモデルに伝える。
function todoItemError(index: number, expected: string): string {
  return `Hosted todo_write requires item ${index} to have ${expected}. Correct the arguments and retry.`;
}
