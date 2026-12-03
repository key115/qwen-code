import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import { workspaceLabel } from './workspace';

// 【補足】このファイルの役割: `/send` スラッシュコマンドの引数を解析し、送信先ワークスペースを解決する。
// `/send` は、指定したワークスペース（とセッション）にメッセージを送るコマンド。
// 呼び出し元: App.tsx（parseSendCommand でコマンド実行時に解析、getSendWorkspace / resolveSendWorkspace で
// 入力中の補完や送信先の確定に使う）。

/**
 * `/send [--workspace <name|path|id>] [--session-id <id>] <message>`.
 *
 * Options come first; everything after them is the message, newlines
 * included. A value may be quoted ("…" or '…') when it holds spaces, and
 * `--option=value` works too. Without `--session-id` the message starts a new
 * session; without `--workspace` it goes to the current workspace.
 *
 * 日本語
 * `/send [--workspace <名前|パス|ID>] [--session-id <ID>] <メッセージ>`。
 *
 * オプションが先に来て、それ以降はすべて（改行も含めて）メッセージになる。値に空白を含む場合は
 * クォート（"…" または '…'）でき、`--option=value` 形式も使える。`--session-id` が無ければ
 * メッセージは新しいセッションを開始し、`--workspace` が無ければ現在のワークスペースに送られる。
 *
 * 【補足】この型は「判別可能なユニオン型（discriminated union）」。`ok` の値（true / false）で
 * どちらの形かが決まり、`if (parsed.ok)` で分岐するとその中では対応するプロパティだけが型として見える。
 * Java なら Result<Success, Failure> 的なクラス階層で表すところを、オブジェクトの形で表現している。
 */
export type SendCommandParse =
  | { ok: true; workspace?: string; sessionId?: string; message: string }
  | {
      ok: false;
      error: 'missing-message' | 'missing-value' | 'duplicate-option';
      option?: string;
    };

// 【補足】`as const` を付けると配列が readonly のタプル型になり、要素が string ではなく
// '--workspace' | '--session-id' というリテラル型として扱われる。次行の
// `(typeof SEND_COMMAND_OPTIONS)[number]` はその要素型のユニオン（= 使えるオプション名の型）を取り出す。
export const SEND_COMMAND_OPTIONS = ['--workspace', '--session-id'] as const;
type SendOption = (typeof SEND_COMMAND_OPTIONS)[number];

// 【補足】text の start 位置から 1 つのオプション値を読む。
//   - クォートで始まる場合: 対応する閉じクォートまでを値とする（閉じが無ければ undefined = 値なし）
//   - それ以外: 次の空白までを値とする
// 戻り値の end は値の直後の位置で、呼び出し側はそこから解析を続ける。
function readValue(
  text: string,
  start: number,
): { value: string; end: number } | undefined {
  const quote = text[start];
  if (quote === '"' || quote === "'") {
    const close = text.indexOf(quote, start + 1);
    if (close === -1) return undefined;
    return { value: text.slice(start + 1, close), end: close + 1 };
  }
  const match = /^\S+/.exec(text.slice(start));
  return match ? { value: match[0], end: start + match[0].length } : undefined;
}

// 【補足】引数文字列の先頭から既知のオプションを順に読み取る。オプションでない語に到達したら終了し、
// その位置（pos）以降がメッセージ本文になる。
// 手順（ループ 1 回 = オプション 1 つ）:
//   1. 空白（改行含む）を読み飛ばす
//   2. 現在位置が `--workspace` / `--session-id` で始まり、直後が空白・`=`・終端かを確認
//      （`--workspaces` のような別の語を誤認しないため）。該当しなければ終了
//   3. 同じオプションが 2 回目なら duplicate-option エラー
//   4. `=` なら 1 文字進め、そうでなければ改行以外の空白を読み飛ばす（`[^\S\n]` = 改行を除く空白。
//      値の前で改行すると値の欠落として扱われる）
//   5. 値を読み、空なら missing-value エラー。読めたら保存して続行
// 例: '--workspace "my ws" hello' → values={'--workspace':'my ws'}, pos は hello の直前
function readSendOptions(args: string): {
  values: Partial<Record<SendOption, string>>;
  pos: number;
  error?: Extract<SendCommandParse, { ok: false }>;
} {
  const values: Partial<Record<SendOption, string>> = {};
  let pos = 0;
  for (;;) {
    while (pos < args.length && /\s/.test(args[pos]!)) pos += 1;
    const option = SEND_COMMAND_OPTIONS.find(
      (name) =>
        args.startsWith(name, pos) &&
        (pos + name.length === args.length ||
          /[\s=]/.test(args[pos + name.length]!)),
    );
    if (!option) break;
    if (values[option] !== undefined) {
      return {
        values,
        pos,
        error: { ok: false, error: 'duplicate-option', option },
      };
    }
    pos += option.length;
    if (args[pos] === '=') {
      pos += 1;
    } else {
      while (pos < args.length && /[^\S\n]/.test(args[pos]!)) pos += 1;
    }
    const read = readValue(args, pos);
    if (!read || !read.value.trim()) {
      return {
        values,
        pos,
        error: { ok: false, error: 'missing-value', option },
      };
    }
    values[option] = read.value.trim();
    pos = read.end;
  }
  return { values, pos };
}

// 【補足】`--workspace` の値だけを取り出す（エラーは無視）。App.tsx で入力途中の `/send` から
// 送信先ワークスペースを推定するのに使う。
export function getSendWorkspace(args: string): string | undefined {
  return readSendOptions(args).values['--workspace'];
}

// 【補足】`/send` の引数全体を解析する（args は `/send` の後ろの文字列）。オプション解析エラーが
// あればそれを返し、本文が空なら missing-message。成功時は指定されたオプションだけを
// スプレッド構文（`...`）で条件付きにプロパティとして含める（未指定なら workspace/sessionId キー自体が無い）。
export function parseSendCommand(args: string): SendCommandParse {
  const { values, pos, error } = readSendOptions(args);
  if (error) return error;
  const message = args.slice(pos).trim();
  if (!message) return { ok: false, error: 'missing-message' };
  return {
    ok: true,
    ...(values['--workspace'] ? { workspace: values['--workspace'] } : {}),
    ...(values['--session-id'] ? { sessionId: values['--session-id'] } : {}),
    message,
  };
}

// 【補足】Extract<Union, Shape> はユニオン型から Shape に当てはまるメンバーだけを取り出す組み込み型。
// ここでは成功側 `{ ok: true; ... }` の型だけを SendCommand として公開している。
export type SendCommand = Extract<SendCommandParse, { ok: true }>;

/**
 * Map a `--workspace` value to a registered workspace: its path or id, or
 * its name when only one workspace has that name. Anything else goes to the
 * daemon as typed, which refuses what it does not know.
 *
 * 日本語
 * `--workspace` の値を登録済みワークスペースに対応付ける: パスか ID に一致すればそれ、
 * 同じ名前のワークスペースが 1 つだけならその名前で一致させる。それ以外は入力されたまま
 * デーモンに渡し、デーモンが未知のものを拒否する。
 * 【補足】戻り値は常にワークスペースの cwd（パス）か、解決できなかった場合の元の文字列。
 * 名前の比較は大文字小文字を区別しない。同名が複数あると曖昧なので解決しない。
 */
export function resolveSendWorkspace(
  workspaces: readonly DaemonWorkspaceCapability[],
  value: string,
): string {
  const exact = workspaces.find(
    (workspace) => workspace.cwd === value || workspace.id === value,
  );
  if (exact) return exact.cwd;
  const name = value.toLowerCase();
  const named = workspaces.filter(
    (workspace) => workspaceLabel(workspace).toLowerCase() === name,
  );
  return named.length === 1 ? named[0]!.cwd : value;
}
