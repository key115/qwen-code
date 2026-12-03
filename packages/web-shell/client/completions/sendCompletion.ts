import type {
  SlashArgumentCompleter,
  SlashCommandCompletionResult,
} from './slashCompletion';
import { SEND_COMMAND_OPTIONS } from '../utils/sendCommand';

// 【補足】このファイルの役割:
// `/send` コマンド（別のワークスペース／セッションへメッセージを送る）の引数補完を作る。
// App.tsx が createSendArgumentCompleter() で補完関数を作り、slashCompletion.ts の
// getSlashCommandCompletionResult() に argumentCompleter として渡す。
// 補完対象: オプション名（--workspace / --session-id）、登録済みワークスペース、選んだワークスペースのセッション。

// 【補足】`(typeof X)[number]` は「配列 X の要素の型」を取り出す書き方。SEND_COMMAND_OPTIONS は
// `as const` で宣言されているので、SendOption は '--workspace' | '--session-id' のユニオン型になる。
type SendOption = (typeof SEND_COMMAND_OPTIONS)[number];

export interface SendCompletionChoice {
  /** What goes into the command line. （コマンドラインに挿入される値） */
  value: string;
  label: string;
  detail?: string;
}

// 【補足】補完候補の取得元。App.tsx 側が現在のワークスペース一覧やセッション一覧から組み立てて渡す
// （このモジュール自体はデータ取得をしない＝依存を注入する形）。
export interface SendCompletionSources {
  /** `--workspace` choices; `value` is what the command resolves to `cwd`. （`--workspace` の候補。`value` はコマンドが `cwd` に解決する値） */
  workspaces: ReadonlyArray<SendCompletionChoice & { cwd: string }>;
  /** The workspace `/send` targets without `--workspace`. （`--workspace` 無しのとき `/send` が対象とするワークスペース） */
  currentWorkspaceCwd: string;
  // 【補足】入力された --workspace の値を、ワークスペースの cwd（作業ディレクトリ）に解決する。
  resolveWorkspace(value: string): string;
  /** `--session-id` choices for a workspace, or `undefined` until loaded. （そのワークスペースの `--session-id` 候補。読み込み完了までは `undefined`） */
  sessionsFor(
    workspaceCwd: string,
  ): readonly SendCompletionChoice[] | undefined;
  // 【補足】オプション名の説明文（翻訳済み）を返す。
  optionDetail(option: SendOption): string;
}

// 【補足】引数をトークンに分ける正規表現。"..." / '...'（閉じ引用符が未入力でも可）か、空白を含まない語。
// 例: `--workspace "my ws" --session-id ab` → ['--workspace', '"my ws"', '--session-id', 'ab']
const TOKEN = /"[^"]*"?|'[^']*'?|\S+/g;

// 【補足】トークンの引用符を外す。閉じ引用符がまだ無い入力途中（例: `"my w`）は先頭だけ外す。
function unquote(token: string): string {
  const quote = token[0];
  if (quote !== '"' && quote !== "'") return token;
  return token.length > 1 && token.endsWith(quote)
    ? token.slice(1, -1)
    : token.slice(1);
}

// 【補足】空白を含む値は補完で挿入するときにダブルクォートで囲む。
function quoteIfNeeded(value: string): string {
  return /\s/.test(value) ? `"${value}"` : value;
}

/**
 * Completes `/send` options and their values: option names, registered
 * workspaces, and the sessions of the chosen workspace. Once the message
 * starts, it offers nothing. Each item replaces the line up to the cursor.
 *
 * 日本語
 * `/send` のオプションとその値を補完する: オプション名、登録済みワークスペース、選んだワークスペースの
 * セッション。メッセージ本文が始まったら何も提示しない。各候補はカーソルまでの行全体を置き換える。
 *
 * 【補足】戻り値の関数の返り値は SlashArgumentCompleter の約束に従う:
 * - undefined: この行は `/send` ではない（通常のスラッシュ補完に任せる）
 * - null: `/send` だが補完メニューを出さない
 * - 結果オブジェクト: 補完候補
 * 処理の流れ:
 * 1. `/send␣` で始まらなければ終了（`/send` ちょうどなら null、それ以外は undefined）。
 * 2. 引数をトークン化し、行末が空白でなければ最後のトークンを「入力中の語」として取り出す。
 * 3. 入力済みトークンを「オプション名→値」の組として解釈する。オプションでない語があれば本文開始とみなし null。
 * 4. 直前がオプション名なら、その値の候補（ワークスペース or セッション）を出す。
 *    そうでなければ、まだ使っていないオプション名を候補にする（入力中の語が `-` 始まりでなければ本文なので null）。
 * 5. 入力中の語で部分一致フィルターし、「行頭〜入力中の語の前」＋候補値＋空白を apply（挿入文字列）にする。
 */
export function createSendArgumentCompleter(
  sources: SendCompletionSources,
): SlashArgumentCompleter {
  return (line) => {
    const head = /^\/send(\s+)/.exec(line);
    if (!head) return /^\/send$/.test(line) ? null : undefined;
    const args = line.slice(head[0].length);
    const tokens = Array.from(args.matchAll(TOKEN), (match) => ({
      text: match[0],
      start: head[0].length + match.index,
    }));
    const current = /\s$/.test(line) ? undefined : tokens.pop();
    const typedFrom = current?.start ?? line.length;
    const typed = current?.text ?? '';
    // Every token before the one being typed is an option and its value.
    // 日本語: 入力中のトークンより前のトークンは、すべて「オプションとその値」の組である。
    // 【補足】pending は「値待ちのオプション」。オプション名を読んだら pending にし、次のトークンを値とする。
    const used = new Map<SendOption, string>();
    let pending: SendOption | undefined;
    for (const token of tokens) {
      if (pending) {
        used.set(pending, unquote(token.text));
        pending = undefined;
        continue;
      }
      const option = SEND_COMMAND_OPTIONS.find((name) => name === token.text);
      if (!option) return null;
      pending = option;
    }

    // 【補足】--session-id の候補は、先に --workspace が指定されていればそのワークスペース、
    // 無ければ現在のワークスペースのセッション一覧から取る（未読み込みなら undefined → null を返す）。
    let choices: readonly SendCompletionChoice[] | undefined;
    if (pending === '--workspace') {
      choices = sources.workspaces;
    } else if (pending === '--session-id') {
      const named = used.get('--workspace');
      const cwd =
        named === undefined
          ? sources.currentWorkspaceCwd
          : sources.resolveWorkspace(named);
      choices = sources.sessionsFor(cwd);
    } else {
      if (typed && !typed.startsWith('-')) return null;
      choices = SEND_COMMAND_OPTIONS.filter((option) => !used.has(option)).map(
        (option) => ({
          value: option,
          label: option,
          detail: sources.optionDetail(option),
        }),
      );
    }
    if (!choices) return null;

    const query = unquote(typed).toLowerCase();
    const matching = choices.filter(
      (choice) =>
        !query ||
        choice.label.toLowerCase().includes(query) ||
        choice.value.toLowerCase().includes(query),
    );
    if (matching.length === 0) return null;
    const prefix = line.slice(0, typedFrom);
    const items: SlashCommandCompletionResult['items'] = matching.map(
      (choice) => ({
        id: `${pending ?? 'option'}:${choice.value}`,
        label: choice.label,
        ...(choice.detail ? { detail: choice.detail } : {}),
        apply: `${prefix}${quoteIfNeeded(choice.value)} `,
      }),
    );
    // 【補足】from/to は「行内の」オフセット。呼び出し側（getSlashCommandCompletionResult）が
    // 行の開始位置を足して文書全体のオフセットに直す。
    return {
      kind: 'subcommand',
      from: 0,
      to: line.length,
      query: typed,
      items,
    };
  };
}
