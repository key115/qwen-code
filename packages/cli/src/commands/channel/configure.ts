// 【補足】このファイルの役割: `qwen channel configure-weixin [action]` コマンド。WeChat（微信）チャネル用の
// 認証情報を QR コードログインで取得し、@qwen-code/channel-weixin のアカウントストア（状態ディレクトリの
// account.json）に保存する。action: 省略=ログイン / "clear"=認証情報削除 / "status"=保存状態の表示
// （status は describe には書かれていないが実装上は受け付ける）。
// ログイン処理そのもの（startLogin / waitForLogin）は channel-weixin パッケージにあり、デーモン（qwen serve）から
// ブラウザー経由でも同じ処理が使われる。ここは端末向けの表示だけを担当する。
import type { CommandModule } from 'yargs';
import { writeStderrLine, writeStdoutLine } from '../../utils/stdioHelpers.js';
import {
  loadAccount,
  saveAccount,
  clearAccount,
  DEFAULT_BASE_URL,
} from '@qwen-code/channel-weixin/accounts';
import {
  startLogin,
  waitForLogin,
  type WeixinQrCode,
} from '@qwen-code/channel-weixin/login';

/**
 * The login helpers report progress as events so the daemon can serve them to
 * a browser; the terminal rendering lives here.
 */
// ログイン用のヘルパーは進捗をイベントで伝え、デーモンからブラウザーへ配信できるようにする。
// 端末への表示はここで行う。
function printQrCode(qr: WeixinQrCode): void {
  if (qr.qrcodeUrl) {
    writeStderrLine(`QR code URL: ${qr.qrcodeUrl}`);
    writeStderrLine('Scan this URL with WeChat.');
  }
  writeStderrLine('Scan the QR code with WeChat to connect.');
}

// 【補足】CommandModule<object, { action: string | undefined }> はジェネリクスで、
// 第 1 型引数が親から受け取る引数型、第 2 型引数が handler に渡る argv の型。
// QR コード関連の案内は標準エラー、結果メッセージは標準出力に書き分けている。
export const configureWeixinCommand: CommandModule<
  object,
  { action: string | undefined }
> = {
  command: 'configure-weixin [action]',
  describe: 'Configure WeChat channel (login via QR code)',
  builder: (yargs) =>
    yargs.positional('action', {
      type: 'string',
      describe: '"clear" to remove stored credentials, omit to login',
    }),
  handler: async (argv) => {
    const { action } = argv;

    if (action === 'clear') {
      clearAccount();
      writeStdoutLine('WeChat credentials cleared.');
      return;
    }

    if (action === 'status') {
      const account = loadAccount();
      if (account) {
        writeStdoutLine(`WeChat account configured (saved ${account.savedAt})`);
        writeStdoutLine(`  Base URL: ${account.baseUrl}`);
        if (account.userId) {
          writeStdoutLine(`  User ID: ${account.userId}`);
        }
      } else {
        writeStdoutLine('WeChat account not configured.');
      }
      return;
    }

    // Default action: login
    // 既定の操作はログイン。
    const existing = loadAccount();
    if (existing) {
      writeStdoutLine(
        `Existing WeChat credentials found (saved ${existing.savedAt}).`,
      );
      writeStdoutLine('Re-running login will overwrite them.\n');
    }

    const baseUrl = DEFAULT_BASE_URL;

    writeStdoutLine('Starting WeChat QR code login...\n');

    // 【補足】ログインの流れ:
    //   1. startLogin でサーバーから QR コードを発行してもらい表示する
    //   2. waitForLogin がスキャン完了・確認までポーリングし、途中経過を onEvent で通知する
    //      （scanned=スキャン済み / expired=期限切れで再発行 / それ以外=新しい QR コード）
    //   3. 接続できてトークンを得たら saveAccount で保存。失敗時は終了コード 1 で終了する
    try {
      const qrcode = await startLogin(baseUrl);
      printQrCode(qrcode);
      const result = await waitForLogin({
        qrcodeId: qrcode.qrcodeId,
        apiBaseUrl: baseUrl,
        onEvent: (event) => {
          if (event.type === 'scanned') {
            writeStderrLine('QR code scanned, waiting for confirmation...');
          } else if (event.type === 'expired') {
            writeStderrLine('QR code expired, refreshing...');
          } else {
            printQrCode(event);
          }
        },
      });

      if (result.connected && result.token) {
        saveAccount({
          token: result.token,
          baseUrl: result.baseUrl || baseUrl,
          userId: result.userId,
          savedAt: new Date().toISOString(),
        });
        writeStdoutLine('\n' + result.message);
        writeStdoutLine(
          'Credentials saved. You can now start a weixin channel with:',
        );
        writeStdoutLine('  qwen channel start <name>');
      } else {
        writeStderrLine('\n' + result.message);
        process.exit(1);
      }
    } catch (err) {
      writeStderrLine(
        `Login failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      process.exit(1);
    }
  },
};
