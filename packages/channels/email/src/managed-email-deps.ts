// 【補足】このファイルの役割: マネージド版メールアダプター（ManagedEmailAdapter）が使う外部依存
// （IMAP クライアント・SMTP トランスポート・メールパーサー・ファイルロック）の本番実装を生成する。
// 依存を関数として差し込む設計にしているので、テストでは偽物（モック）を渡せる。
// 呼び出し元: index.ts から再エクスポートされ、packages/cli/src/commands/channel/managed-email.ts 等が使う。
import type { ManagedEmailAdapterDeps } from './managed-email-adapter.js';

/**
 * The production dependencies of the managed email adapter: the same IMAP,
 * SMTP, parser and lock the Legacy adapter uses, with the same transport
 * hardening (TLS required, no file or URL access, bounded timeouts).
 *
 * 日本語
 * マネージド版メールアダプターの本番用依存関係。レガシー版アダプターと同じ IMAP、SMTP、パーサー、
 * ロックを使い、同じ通信の堅牢化（TLS 必須、ファイル/URL アクセス禁止、タイムアウトの上限設定）を施す。
 * 【補足】各ライブラリは `await import(...)`（動的 import）で必要になった時点で読み込む。
 * メールチャンネルを使わない場合に起動時間とメモリを無駄にしないため。
 */
export function createManagedEmailDeps(): ManagedEmailAdapterDeps {
  return {
    // 【補足】imapflow の IMAP クライアントを生成する（接続はまだしない）。
    // secure=false でも doSTARTTLS で暗号化を強制し、証明書検証（rejectUnauthorized）を必須にする。
    // disableAutoIdle: IDLE（サーバープッシュ）を自動で使わず、アダプター側のポーリングで制御する。
    // `...(cond ? {} : {...})` はスプレッド構文で、条件によってプロパティを足すかどうかを切り替える書き方。
    createImap: async (settings) => {
      const { default: imapflow } = await import('imapflow');
      const { ImapFlow: Client } = imapflow;
      return new Client({
        host: settings.imapHost,
        port: settings.imapPort,
        secure: settings.imapSecure,
        ...(settings.imapSecure ? {} : { doSTARTTLS: true }),
        tls: { rejectUnauthorized: true },
        auth: { user: settings.imapUser, pass: settings.imapPassword },
        logger: false,
        disableAutoIdle: true,
        connectionTimeout: 30_000,
        greetingTimeout: 30_000,
        socketTimeout: 60_000,
      });
    },
    // 【補足】nodemailer の SMTP トランスポートを生成する。requireTLS で平文送信を禁止し、
    // disableFileAccess / disableUrlAccess で添付指定によるローカルファイル・URL の読み込みを禁止する
    // （エージェント出力経由でファイルを外部送信されることを防ぐセキュリティ対策）。
    createSmtp: async (settings) => {
      const { default: nodemailer } = await import('nodemailer');
      return nodemailer.createTransport({
        host: settings.smtpHost,
        port: settings.smtpPort,
        secure: settings.smtpSecure,
        requireTLS: true,
        tls: { rejectUnauthorized: true },
        auth: { user: settings.smtpUser, pass: settings.smtpPassword },
        logger: false,
        debug: false,
        connectionTimeout: 30_000,
        greetingTimeout: 30_000,
        socketTimeout: 60_000,
        disableFileAccess: true,
        disableUrlAccess: true,
      });
    },
    parse: async () => (await import('mailparser')).default.simpleParser,
    // 【補足】proper-lockfile で状態ディレクトリに排他ロックを取る（同じメールボックスを複数プロセスが
    // 同時に処理して二重返信するのを防ぐ）。retries: 0 なので取得できなければ即失敗。
    // onCompromised はロックが失われた（期限切れ・他者に奪われた）ときに呼ばれる。
    lock: async (directory, onCompromised) => {
      const { default: lockfile } = await import('proper-lockfile');
      const { mkdirSync } = await import('node:fs');
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      return lockfile.lock(directory, { retries: 0, onCompromised });
    },
  };
}
