// 【補足】このファイルの役割: mobile-mcp 用の簡易ロガー。
// stdio トランスポートでは stdout が MCP の JSON-RPC 通信路なので、ログは必ず stderr（console.error）に出す。
// 環境変数 LOG_FILE が設定されていれば、タイムスタンプ付きでそのファイルにも追記する
// （appendFileSync による同期書き込みなので、ログ行の順序が保たれる）。
// server.ts / index.ts / image-utils.ts / iphone-simulator.ts などから import される。
import { appendFileSync } from 'node:fs';

const writeLog = (message: string) => {
  if (process.env.LOG_FILE) {
    const logfile = process.env.LOG_FILE;
    const timestamp = new Date().toISOString();
    const levelStr = 'INFO';
    const logMessage = `[${timestamp}] ${levelStr} ${message}`;
    appendFileSync(logfile, logMessage + '\n');
  }

  console.error(message);
};

// 【補足】trace / error は現状まったく同じ動作（レベル表記も常に 'INFO'）。呼び出し側で意図を区別するための名前。
export const trace = (message: string) => {
  writeLog(message);
};

export const error = (message: string) => {
  writeLog(message);
};
