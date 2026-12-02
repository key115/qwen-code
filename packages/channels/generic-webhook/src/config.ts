/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 汎用 Webhook チャネル（generic-webhook）の設定値を検証し、
// 型付きの GenericWebhookConfig に変換する。
// - 呼び出し元 1: ./generic-webhook-channel.ts の GenericWebhookChannel.connect()
//   （実行時。環境変数参照 `$VAR` は CLI 側で展開済みなので allowEnvironmentReferences=false）。
// - 呼び出し元 2: ./index.ts の plugin.management.validateConfig()（Web UI などの設定画面での検証。
//   保存される設定はまだ `$VAR` のままなので allowEnvironmentReferences=true で呼ぶ）。
// - `$VAR` の展開は packages/cli/src/commands/channel/config-utils.ts が
//   requiredConfigFields / envResolvableConfigFields をもとに行う。
// - URL の宛先制限（公開ネットワークのみ / プライベート許可）は @qwen-code/network-policy に委譲する。
import { parseNetworkTargetUrl } from '@qwen-code/network-policy';
import type { NetworkPolicy } from '@qwen-code/network-policy';

// 【補足】`$NAME` 形式の環境変数参照だけにマッチする正規表現（`${NAME}` や部分埋め込みは対象外）。
const ENVIRONMENT_REFERENCE = /^\$[A-Za-z_][A-Za-z0-9_]*$/;
// 【補足】Bearer トークンとして許す文字種（RFC 6750 の b64token 相当: 英数字と `-._~+/`、末尾の `=` パディング）。
// 改行などを含むトークンで Authorization ヘッダーを壊されるのを防ぐ。
const BEARER_TOKEN = /^[A-Za-z0-9._~+/-]+=*$/;
// 【補足】URL に含まれてはいけない文字: 空白、バックスラッシュ、制御文字（U+0000〜U+001F, U+007F）。
// WHATWG URL パーサーはこれらを黙って除去・変換することがあり、検証時と実際の送信先がずれる恐れがあるため
// 事前に拒否する【推測】。下の eslint-disable は制御文字を正規表現に書くことへの警告を抑止するもの。
// eslint-disable-next-line no-control-regex
const INVALID_URL_CHARACTER = /[\s\\\u0000-\u001f\u007f]/u;

// 【補足】検証済みの設定。webhookUrl は送信先、bearerToken は任意（`?:` はオプショナルプロパティで、
// Java の null 許容フィールドに近いが「プロパティ自体が無い」ことも表せる）、
// networkPolicy は 'public'（公開 HTTPS のみ）か 'allow-private'（ローカル/プライベートも許可）。
export interface GenericWebhookConfig {
  webhookUrl: string;
  bearerToken?: string;
  networkPolicy: NetworkPolicy;
}

// 【補足】生の設定オブジェクトを検証して GenericWebhookConfig を返す。不正なら Error を投げる
// （メッセージは index.ts の validateConfig でそのまま UI に表示される）。
// allowEnvironmentReferences = false はデフォルト引数（Java のオーバーロードの代わり）。
// 処理の流れ:
//   1. allowPrivateNetwork（任意の boolean）からネットワークポリシーを決める。
//   2. webhookUrl を検証する（`$VAR` 参照が許可されていればそのまま通す）。
//   3. bearerToken（任意）の文字種を検証する（同じく `$VAR` 参照は許可時のみ通す）。
export function parseGenericWebhookConfig(
  config: Readonly<Record<string, unknown>>,
  allowEnvironmentReferences = false,
): GenericWebhookConfig {
  const allowPrivateNetwork = config['allowPrivateNetwork'];
  if (
    allowPrivateNetwork !== undefined &&
    typeof allowPrivateNetwork !== 'boolean'
  ) {
    throw new Error('Generic webhook allowPrivateNetwork must be a boolean.');
  }
  const networkPolicy =
    allowPrivateNetwork === true ? 'allow-private' : 'public';
  const webhookUrl = config['webhookUrl'];
  // 【補足】try 内の `throw new Error()` は空メッセージで投げ、catch で統一メッセージに置き換える
  // （どの検査で落ちたかを利用者に区別させる必要がないため、メッセージを 1 か所にまとめている）。
  try {
    if (typeof webhookUrl !== 'string') throw new Error();
    if (
      !allowEnvironmentReferences ||
      !ENVIRONMENT_REFERENCE.test(webhookUrl)
    ) {
      // 【補足】`scheme://` 直後のオーソリティ部（ホスト[:ポート]、ユーザー情報を含みうる）を生の文字列から取り出す。
      // `?.[1]` はオプショナルチェーンで、マッチしなければ undefined になる。
      // `@` を含む（= user:pass@host の認証情報入り）URL、フラグメント `#` 付き、不正文字入りは拒否する。
      // URL クラスに通す前に生文字列で検査することで、パーサーの正規化に頼らず判定できる。
      const authority = /^https?:\/\/([^/?#]+)/i.exec(webhookUrl)?.[1];
      if (
        !authority ||
        authority.includes('@') ||
        webhookUrl.includes('#') ||
        INVALID_URL_CHARACTER.test(webhookUrl)
      ) {
        throw new Error();
      }
      // 【補足】ポリシー検査（public なら HTTPS 必須など）。DNS 解決による宛先 IP の検査は
      // 送信時に generic-webhook-channel.ts の post() → resolveNetworkTarget() で行う。
      parseNetworkTargetUrl(webhookUrl, networkPolicy);
    }
  } catch {
    throw new Error(
      'Generic webhook URL must be an absolute HTTP(S) URL permitted by its network policy, without credentials, fragments or whitespace.',
    );
  }
  const bearerToken = config['bearerToken'];
  if (
    bearerToken !== undefined &&
    (typeof bearerToken !== 'string' ||
      (!BEARER_TOKEN.test(bearerToken) &&
        !(
          allowEnvironmentReferences && ENVIRONMENT_REFERENCE.test(bearerToken)
        )))
  ) {
    throw new Error(
      'Generic webhook Bearer token must be a valid non-empty token.',
    );
  }
  // 【補足】`...(cond ? {} : { bearerToken })` は条件付きスプレッド。トークン未指定時は
  // bearerToken プロパティ自体を含めない（undefined 値のキーを作らない）。
  // ここで webhookUrl が string 型として扱えるのは、上の try 内の typeof 検査による型の絞り込みのおかげ。
  return {
    webhookUrl,
    ...(bearerToken === undefined ? {} : { bearerToken }),
    networkPolicy,
  };
}
