// 【補足】このファイルの役割: SDK と CLI 子プロセス間の通信形式「JSON Lines」（1 行 = 1 つの JSON）
// の書き出し・読み込みを行うユーティリティ。
// - 送信: query/Query.ts・query/createQuery.ts が serializeJsonLine() で 1 行にして CLI の stdin へ書く。
// - 受信: transport/ProcessTransport.ts が CLI の stdout を行単位で読み、parseJsonLinesStream() で
//   メッセージオブジェクトに変換する。
// 壊れた行や type を持たない行は例外にせず「警告ログを出して読み飛ばす」方針で、
// CLI が JSON 以外のデバッグ出力を混ぜても通信全体が止まらないようにしている。
import { SdkLogger } from './logger.js';

// 【補足】メッセージを JSON 文字列化し、行区切りの改行を付けて返す。
// 循環参照などで JSON.stringify が失敗した場合は、原因が分かるメッセージ付きの Error に包み直す。
export function serializeJsonLine(message: unknown): string {
  try {
    return JSON.stringify(message) + '\n';
  } catch (error) {
    throw new Error(
      `Failed to serialize message to JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

// 【補足】1 行を JSON として解析する。失敗しても例外を投げず null を返す（先頭 100 文字を警告ログへ）。
// context はログの出所を示すラベル。
export function parseJsonLineSafe(
  line: string,
  context = 'JsonLines',
): unknown | null {
  const logger = SdkLogger.createLogger(context);
  try {
    return JSON.parse(line);
  } catch (error) {
    logger.warn(
      'Failed to parse JSON line, skipping:',
      line.substring(0, 100),
      error instanceof Error ? error.message : String(error),
    );
    return null;
  }
}

// 【補足】CLI のメッセージはすべて文字列の type フィールド（'assistant'、'result' など）で種類を表すので、
// それを最低限の妥当性チェックとして使う。
export function isValidMessage(message: unknown): boolean {
  return (
    message !== null &&
    typeof message === 'object' &&
    'type' in message &&
    typeof (message as { type: unknown }).type === 'string'
  );
}

// 【補足】`async function*` は非同期ジェネレーター。行の非同期イテラブルを受け取り、
// 空行・JSON でない行・type の無い行を捨てつつ、正しいメッセージだけを yield で 1 件ずつ返す。
// 呼び出し側は `for await (const msg of parseJsonLinesStream(lines))` で受け取る。
export async function* parseJsonLinesStream(
  lines: AsyncIterable<string>,
  context = 'JsonLines',
): AsyncGenerator<unknown, void, unknown> {
  const logger = SdkLogger.createLogger(context);
  for await (const line of lines) {
    if (line.trim().length === 0) {
      continue;
    }

    const message = parseJsonLineSafe(line, context);

    if (message === null) {
      continue;
    }

    if (!isValidMessage(message)) {
      logger.warn(
        "Invalid message structure (missing 'type' field), skipping:",
        line.substring(0, 100),
      );
      continue;
    }

    yield message;
  }
}
