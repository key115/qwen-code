import type { WebShellSlashCommandHandler } from '../App';

// 【補足】このファイルの役割: 入力されたスラッシュコマンドを、ホスト（Web Shell を埋め込んだアプリ）が
// 渡した onSlashCommand コールバックに先に渡す。ホストが true を返したら、Web Shell 組み込みや
// デーモン側のコマンド処理をスキップする。
// 呼び出し元: App.tsx（invokeSlashCommandHandler(text, onSlashCommandRef.current, reportError)）、ChatPane.tsx。

// 【補足】行頭の `/コマンド名` を取り出す正規表現。コマンド名は空白と `/` 以外の文字列で、
// 直後が空白か文字列終端であること（先読み `(?=\s|$)`）。例: '/model qwen' → match[1]='model'。
// `/path/to/file` のようなパスはコマンド名に `/` が入るためマッチしない。

export const SLASH_COMMAND_PATTERN = /^\/([^\s/]+)(?=\s|$)/;

// 【補足】戻り値 true = ホストが処理済み（以降の既定処理をしない）、false = 既定処理を続ける。
// ハンドラー未設定、スラッシュコマンドでない、ハンドラーが true 以外を返した、例外を投げた、の
// いずれの場合も false。例外は reportError で報告し、ホストの不具合で入力処理が止まらないようにする。
// command は小文字化して渡すので、ホスト側は大文字小文字を気にせず比較できる。
export function invokeSlashCommandHandler(
  input: string,
  handler: WebShellSlashCommandHandler | undefined,
  reportError: (error: unknown, fallback: string) => void,
): boolean {
  if (!handler) return false;
  const match = input.match(SLASH_COMMAND_PATTERN);
  if (!match) return false;
  try {
    return (
      handler({
        command: match[1].toLowerCase(),
        args: input.slice(match[0].length).trim(),
        input,
      }) === true
    );
  } catch (error: unknown) {
    reportError(error, 'onSlashCommand callback failed');
    return false;
  }
}
