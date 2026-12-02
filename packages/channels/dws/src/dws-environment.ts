/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: DingTalk Workspace（DWS）の外部 CLI `dws` を子プロセスとして
// 起動するときに渡す環境変数を組み立てる。親プロセス（Qwen Code）の環境変数をそのまま渡すと
// API キーなどの秘密情報が子プロセスに漏れるため、許可リスト方式で必要なものだけを残す。
// 呼び出し元: dws-client.ts の runDws 系処理（execFile の env）と
// dws-event-stream.ts の startDwsEventProcess()（spawn の env）。
import process from 'node:process';

// 【補足】子プロセスへ引き継ぐことを許可する環境変数名（大文字で比較）。
// PATH/HOME/一時ディレクトリ/ロケール/プロキシ/CA 証明書など、CLI の動作に最低限必要なものだけ。
// Windows 固有のもの（APPDATA, COMSPEC, SYSTEMROOT 等）も含めてクロスプラットフォームで動くようにしている。
const SAFE_KEYS = new Set([
  'AONE_SANDBOX_ID',
  'APPDATA',
  'COMSPEC',
  'HOME',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'LOCALAPPDATA',
  'NO_PROXY',
  'NODE_EXTRA_CA_CERTS',
  'PATH',
  'PATHEXT',
  'SSL_CERT_DIR',
  'SSL_CERT_FILE',
  'SYSTEMROOT',
  'TEMP',
  'TMP',
  'TMPDIR',
  'TZ',
  'USERPROFILE',
  'WINDIR',
]);

// 【補足】source（既定は process.env）から許可された変数だけをコピーした新しい環境変数オブジェクトを返す。
// 引数にデフォルト値を持たせているのはテストで任意の env を注入できるようにするため。
// 戻り値には常に DWS_AGENT_PRODUCT=qwen-code（呼び出し元製品の識別）と
// NO_COLOR=1（ANSI カラーコードを出させず JSON 出力のパースを安定させる）を付与する。
export function dwsProcessEnvironment(
  source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    // 【補足】Windows では環境変数名の大文字小文字が区別されない（例: Path）ため、
    // 判定は大文字化して行い、コピー時は元のキー名を保つ。
    // DWS_ / XDG_ 接頭辞の変数は dws CLI の設定・設定ディレクトリ用として丸ごと許可する。
    const normalizedKey = key.toUpperCase();
    if (
      value !== undefined &&
      (SAFE_KEYS.has(normalizedKey) ||
        normalizedKey.startsWith('DWS_') ||
        normalizedKey.startsWith('XDG_'))
    ) {
      environment[key] = value;
    }
  }
  environment['DWS_AGENT_PRODUCT'] = 'qwen-code';
  environment['NO_COLOR'] = '1';
  return environment;
}
