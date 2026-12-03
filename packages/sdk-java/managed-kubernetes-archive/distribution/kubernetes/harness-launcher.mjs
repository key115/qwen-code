/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Hosted Harness Pod のコンテナのエントリポイント（Dockerfile の ENTRYPOINT）。
// 環境変数とシークレットファイルを検証したうえで、子プロセスとして `qwen serve --profile hosted-harness ...` を
// 起動し、終了コードとシグナル（SIGTERM / SIGINT）を中継する。
// 設定ミスは子プロセスの起動時エラーではなく、ここで「どの環境変数が悪いか」を名指ししたエラーにして早期に止める。
// シークレット（トークン・API キー）は /etc/qwen/secrets のファイルから読み、子プロセスの環境変数として渡す。
// 【補足】このディレクトリ（managed-kubernetes-archive）はビルド対象外の保管用ソース（同ディレクトリの README.md 参照）。
import { spawn } from 'node:child_process';
import console from 'node:console';
import { mkdir, readFile } from 'node:fs/promises';
import process from 'node:process';
import { URL } from 'node:url';

// 【補足】secrets: Kubernetes Secret のマウント先。runtime: 子プロセスの HOME・状態・ワークスペースを置く書き込み可能な領域。
const secrets = '/etc/qwen/secrets';
const runtime = '/var/run/qwen';

// Mirrors the canonical-host gate in managed-runtime-broker-url.ts so a pool
// Secret cannot carry a spelling the Harness resolver refuses at child boot.
//
// 日本語
// managed-runtime-broker-url.ts にある正規ホスト名チェックと同じ判定をここでも行う。
// これにより、子プロセスの起動時に Harness 側のリゾルバーが拒否するような表記のホスト名を、
// プールの Secret に含めたまま起動してしまうことを防ぐ。
// 【補足】判定内容: IPv6（[...]）は 16 進数・コロン・ドットのみ、ホスト名は末尾ドット・空ラベル不可、
// 末尾ラベルが数字（または 0x...）なら先頭 0 無しの 0〜255 を 4 つ並べた IPv4 に限る。
// 最後に、URL パーサーが正規化した hostname と小文字化した入力が一致することを確認する
// （例: "0x7f.1" や "127.1" のような、パーサーが別の IP に解釈し直す表記を拒否）。
const DECIMAL_OCTET = /^(?:0|[1-9]\d{0,2})$/;
function canonicalBrokerHost(rawHost, parsedHostname) {
  if (rawHost.startsWith('[')) {
    const inner = rawHost.slice(1, -1).toLowerCase();
    return /^[0-9a-f:.]+$/.test(inner) && inner.includes(':');
  }
  const lower = rawHost.toLowerCase();
  if (lower.endsWith('.')) return false;
  const labels = lower.split('.');
  if (labels.some((label) => label.length === 0)) return false;
  const last = labels[labels.length - 1] ?? '';
  if (/^\d+$/.test(last) || /^0x[0-9a-f]*$/i.test(last)) {
    return (
      labels.length === 4 &&
      labels.every(
        (octet) => DECIMAL_OCTET.test(octet) && Number(octet) <= 255,
      ) &&
      lower === parsedHostname
    );
  }
  return lower === parsedHostname;
}

// 【補足】シークレットファイルを読み、前後の空白を除いて返す。空や改行・NUL を含む値は
// HTTP ヘッダー等に入れると危険なので拒否する。エラーメッセージにはファイル名だけを含め、値は出さない。
async function secret(name) {
  const value = (await readFile(`${secrets}/${name}`, 'utf8')).trim();
  if (!value || /[\r\n\0]/u.test(value))
    throw new Error(`Invalid ${name} secret file.`);
  return value;
}

// 【補足】メイン処理（トップレベル await を使う ESM スクリプト）。手順:
// 1. インスタンス ID と capability ダイジェストの環境変数を形式チェック
// 2. Broker URL（QWEN_MANAGED_RUNTIME_BROKER_URL）を検証: HTTPS、認証情報・クエリ・フラグメント・パス無し、正規表記
// 3. runtime 配下に home / state / workspace ディレクトリを 0o700（所有者のみ）で作成
// 4. qwen serve を 127.0.0.1:4170 で起動（外部公開は同じ Pod 内のサイドカー経由【推測】）
// 5. SIGTERM / SIGINT を子プロセスへ転送し、子の終了コードをこのプロセスの終了コードにする
try {
  if (
    !/^[A-Za-z0-9._:-]{1,128}$/u.test(
      process.env.QWEN_HOSTED_HARNESS_INSTANCE_ID ?? '',
    )
  )
    throw new Error('A Pod instance identity is required.');
  if (
    !/^sha256:[0-9a-f]{64}$/u.test(
      process.env.QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST ?? '',
    )
  )
    throw new Error('A verified capability digest is required.');
  // Name the variable, never its value: the name changed, and the v0.26.1
  // manifest still sets QWEN_HOSTED_HARNESS_BROKER_URL.
  //
  // 日本語
  // エラーには変数名だけを示し、値は決して出さない。変数名が変更されたが、
  // v0.26.1 のマニフェストはまだ旧名の QWEN_HOSTED_HARNESS_BROKER_URL を設定しているため、
  // 旧名だけが設定されている場合は名前の変更を促すメッセージにする。
  const brokerUrlText = process.env.QWEN_MANAGED_RUNTIME_BROKER_URL;
  if (!brokerUrlText)
    throw new Error(
      process.env.QWEN_HOSTED_HARNESS_BROKER_URL
        ? 'The pool requires a Broker URL in QWEN_MANAGED_RUNTIME_BROKER_URL; rename QWEN_HOSTED_HARNESS_BROKER_URL in the Deployment.'
        : 'The pool requires a Broker URL in QWEN_MANAGED_RUNTIME_BROKER_URL.',
    );
  let brokerUrl;
  try {
    brokerUrl = new URL(brokerUrlText);
  } catch {
    throw new Error(
      'The pool requires a valid Broker URL in QWEN_MANAGED_RUNTIME_BROKER_URL.',
    );
  }
  if (
    brokerUrl.protocol !== 'https:' ||
    brokerUrl.username ||
    brokerUrl.password ||
    brokerUrl.search ||
    brokerUrl.hash
  )
    throw new Error(
      'The pool requires an HTTPS Broker URL in QWEN_MANAGED_RUNTIME_BROKER_URL.',
    );
  // qwen serve takes an origin only, and would stop at boot without naming
  // the variable.
  //
  // 日本語
  // qwen serve は origin（scheme://host:port）しか受け付けず、パス付きだと
  // どの変数が原因かを示さないまま起動時に停止してしまうので、ここで先に拒否する。
  if (brokerUrl.pathname !== '/' && brokerUrl.pathname !== '')
    throw new Error(
      'The pool requires an origin-only Broker URL in QWEN_MANAGED_RUNTIME_BROKER_URL.',
    );
  // The Harness resolver additionally requires a canonical spelling; refuse
  // here (naming the variable) instead of letting the child exit at boot.
  //
  // 日本語
  // Harness のリゾルバーはさらに正規の表記を要求する。子プロセスが起動時に終了するのを待たず、
  // ここで（変数名を示して）拒否する。
  // 【補足】new URL() は表記を正規化してしまうため、元の文字列を正規表現で分解し、
  // ホスト部（[IPv6] またはホスト名）・ポート・パスを個別に検査している。
  const canonical =
    /^https:\/\/(\[[^\]/?#@\s]+\]|[^:/?#@[\]\s]+)(?::(\d+))?(\/.*)?$/i.exec(
      brokerUrlText,
    );
  const canonicalPort = canonical?.[2];
  if (
    !canonical ||
    !canonicalBrokerHost(canonical[1], brokerUrl.hostname) ||
    (canonical[3] !== undefined && canonical[3] !== '/') ||
    (canonicalPort !== undefined &&
      (!Number.isInteger(Number(canonicalPort)) ||
        Number(canonicalPort) < 1 ||
        Number(canonicalPort) > 65535))
  )
    throw new Error(
      'The pool requires a canonical Broker URL in QWEN_MANAGED_RUNTIME_BROKER_URL.',
    );
  await Promise.all(
    ['home', 'state', 'workspace'].map((name) =>
      mkdir(`${runtime}/${name}`, { recursive: true, mode: 0o700 }),
    ),
  );
  // 【補足】qwen serve を起動する。stdio: 'inherit' で子の標準出力・エラーをそのままコンテナのログに流す。
  // HOME / QWEN_HOME を runtime 配下に向け、各種トークンと OpenAI 互換 API キーをシークレットファイルから渡す。
  const child = spawn(
    '/usr/local/bin/qwen',
    [
      'serve',
      '--profile',
      'hosted-harness',
      '--http-bridge',
      '--no-web',
      '--hostname',
      '127.0.0.1',
      '--port',
      '4170',
      '--workspace',
      `${runtime}/workspace`,
    ],
    {
      cwd: `${runtime}/workspace`,
      stdio: 'inherit',
      env: {
        ...process.env,
        HOME: `${runtime}/home`,
        QWEN_HOME: `${runtime}/state`,
        QWEN_CODE_SYSTEM_SETTINGS_PATH: '/etc/qwen/config/settings.json',
        QWEN_SERVER_TOKEN: await secret('harness-token'),
        QWEN_MANAGED_RUNTIME_BROKER_TOKEN: await secret('broker-token'),
        OPENAI_API_KEY: await secret('model-api-key'),
      },
    },
  );
  for (const signal of ['SIGTERM', 'SIGINT'])
    process.on(signal, () => child.kill(signal));
  child.once('error', () => {
    console.error('Hosted Harness child could not start.');
    process.exitCode = 1;
  });
  // 【補足】子がシグナルで終了した場合は code が null になるので、その場合は 1（異常）とする。
  // `??` は左辺が null / undefined のときだけ右辺を使う演算子。
  child.once('exit', (code, signal) => {
    process.exitCode = code ?? (signal ? 1 : 0);
  });
} catch (error) {
  // Never print child environment or secret file contents.
  // 子プロセスの環境変数やシークレットファイルの内容は決して出力しない。
  // 【補足】"The pool" で始まる自前のメッセージだけをそのまま出し、それ以外（ファイル読み込み失敗など）は
  // 一般的な文言に置き換えて、パスや値が漏れないようにしている。
  console.error(
    error instanceof Error && error.message.startsWith('The pool')
      ? error.message
      : 'Hosted Harness configuration or secret files are invalid.',
  );
  process.exitCode = 1;
}
