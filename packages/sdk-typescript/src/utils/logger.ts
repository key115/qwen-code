// 【補足】このファイルの役割: SDK 内部で使う簡易ロガー SdkLogger を提供する。
// - transport/ProcessTransport.ts のコンストラクタで SdkLogger.configure() が呼ばれ、
//   クエリオプションの debug / stderr 設定が反映される。
// - 各モジュールは SdkLogger.createLogger('スコープ名') でスコープ付きロガーを作って使う
//   （例: utils/jsonLines.ts）。
// - ログレベルの決まり方（優先順）: 明示の logLevel → debug フラグ → 環境変数
//   DEBUG_QWEN_CODE_SDK_LEVEL → 環境変数 DEBUG_QWEN_CODE_SDK → 既定値 'error'。
// 既定では error しか出ないので、SDK を組み込んだアプリの出力を汚さない。

// 【補足】文字列リテラルのユニオン型。この 4 つの文字列以外は代入できない（Java の enum 相当）。
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

// 【補足】configure() に渡す設定。`?` は省略可能なプロパティ。
// stderr を渡すとログの出力先をそのコールバックに差し替えられる（SDK 利用者が自前のログに流す用途）。
export interface LoggerConfig {
  debug?: boolean;
  stderr?: (message: string) => void;
  logLevel?: LogLevel;
}

// 【補足】createLogger() が返す、スコープ名（出所ラベル）を固定したロガーのインターフェース。
// `...args: unknown[]` は可変長引数（Java の Object... args に相当）。
export interface ScopedLogger {
  debug(message: string, ...args: unknown[]): void;
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
}

// 【補足】レベルの大小関係。effectiveLevel 以上の数値を持つレベルだけが出力される。
const LOG_LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

// 【補足】すべて static メンバーのクラス（Java のユーティリティクラス的な使い方）。
// 設定はプロセス内で 1 つだけ共有されるため、最後に configure() した設定が全ロガーに効く。
// なお static メソッド内の `this` はクラス自身（SdkLogger）を指す。
export class SdkLogger {
  private static config: LoggerConfig = {};
  private static effectiveLevel: LogLevel = 'error';

  static configure(config: LoggerConfig): void {
    this.config = config;
    this.effectiveLevel = this.determineLogLevel();
  }

  private static determineLogLevel(): LogLevel {
    if (this.config.logLevel) {
      return this.config.logLevel;
    }

    if (this.config.debug) {
      return 'debug';
    }

    const envLevel = process.env['DEBUG_QWEN_CODE_SDK_LEVEL'];
    if (envLevel && this.isValidLogLevel(envLevel)) {
      return envLevel as LogLevel;
    }

    if (process.env['DEBUG_QWEN_CODE_SDK']) {
      return 'debug';
    }

    return 'error';
  }

  private static isValidLogLevel(level: string): boolean {
    return ['debug', 'info', 'warn', 'error'].includes(level);
  }

  // 【補足】例: effectiveLevel が 'warn' なら warn と error だけ true になる。
  private static shouldLog(level: LogLevel): boolean {
    return LOG_LEVEL_PRIORITY[level] >= LOG_LEVEL_PRIORITY[this.effectiveLevel];
  }

  private static formatTimestamp(): string {
    const now = new Date();
    const year = now.getFullYear();
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const day = String(now.getDate()).padStart(2, '0');
    const hours = String(now.getHours()).padStart(2, '0');
    const minutes = String(now.getMinutes()).padStart(2, '0');
    const seconds = String(now.getSeconds()).padStart(2, '0');
    return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`;
  }

  // 【補足】「2025-01-01 12:00:00 [WARN]  [スコープ] メッセージ 追加引数...」の形式に整形する。
  // 追加引数は文字列ならそのまま、Error は message、その他は JSON 化（失敗時は String()）して連結する。
  private static formatMessage(
    level: LogLevel,
    scope: string,
    message: string,
    args: unknown[],
  ): string {
    const timestamp = this.formatTimestamp();
    const levelStr = `[${level.toUpperCase()}]`.padEnd(7);
    let fullMessage = `${timestamp} ${levelStr} [${scope}] ${message}`;

    if (args.length > 0) {
      const argsStr = args
        .map((arg) => {
          if (typeof arg === 'string') {
            return arg;
          }
          if (arg instanceof Error) {
            return arg.message;
          }
          try {
            return JSON.stringify(arg);
          } catch {
            return String(arg);
          }
        })
        .join(' ');
      fullMessage += ` ${argsStr}`;
    }

    return fullMessage;
  }

  private static log(
    level: LogLevel,
    scope: string,
    message: string,
    args: unknown[],
  ): void {
    if (!this.shouldLog(level)) {
      return;
    }

    const formattedMessage = this.formatMessage(level, scope, message, args);

    // 【補足】出力先: stderr コールバックが設定されていればそれを優先。
    // 無ければ warn/error は標準エラー、debug/info は標準出力へ書く。
    if (this.config.stderr) {
      this.config.stderr(formattedMessage);
    } else {
      if (level === 'warn' || level === 'error') {
        process.stderr.write(formattedMessage + '\n');
      } else {
        process.stdout.write(formattedMessage + '\n');
      }
    }
  }

  // 【補足】アロー関数で書いているので、中の `this` は SdkLogger クラスを指したままになる
  // （通常の function だと呼び出し方次第で this が変わってしまう）。
  static createLogger(scope: string): ScopedLogger {
    return {
      debug: (message: string, ...args: unknown[]) => {
        this.log('debug', scope, message, args);
      },
      info: (message: string, ...args: unknown[]) => {
        this.log('info', scope, message, args);
      },
      warn: (message: string, ...args: unknown[]) => {
        this.log('warn', scope, message, args);
      },
      error: (message: string, ...args: unknown[]) => {
        this.log('error', scope, message, args);
      },
    };
  }

  static getEffectiveLevel(): LogLevel {
    return this.effectiveLevel;
  }
}
