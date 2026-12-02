// 【補足】このファイルの役割: チャネル系プロセス（qwen channel start、qwen serve 配下のチャネルワーカー、
// managed-* コマンド、commands/batch.ts）で使う HTTP プロキシ設定の解決。
// - resolveProxy(): URL を決めて undici のグローバルディスパッチャー（Node.js の fetch が使う HTTP 層）に設定する。
//   start.ts と batch.ts から呼ばれる。
// - resolveProxyUrl(): URL を決めるだけで副作用なし。daemon-worker.ts / managed-dingtalk.ts / managed-github.ts から呼ばれる。
import { normalizeProxyUrl } from '@qwen-code/qwen-code-core';
import { loadUndici } from '../../utils/load-undici.js';

/**
 * Resolve and apply proxy settings for channel service processes.
 *
 * The normal CLI path applies proxy via loadCliConfig -> Config constructor ->
 * setGlobalDispatcher, but channel runtimes do not call loadCliConfig. This
 * mirrors that resolution logic and also returns the resolved URL so channel
 * adapters can configure non-fetch HTTP clients.
 *
 * Async because undici loads behind a dynamic import to keep it out of the
 * eager startup closure (issue #7264).
 */
// チャネルサービスのプロセス用にプロキシ設定を解決・適用する。
// 通常の CLI は loadCliConfig、Config のコンストラクター、setGlobalDispatcher の順で適用するが、チャネルのランタイムは loadCliConfig を呼ばない。
// 同じ解決方法を再現し、fetch 以外を使うアダプターも設定できるよう確定した URL を返す。
// 起動直後の依存に入れないよう undici を動的に読み込むため、処理は非同期（#7264）。
export async function resolveProxy(
  cliProxy?: string,
  settingsProxy?: string,
): Promise<string | undefined> {
  const proxyUrl = resolveProxyUrl(cliProxy, settingsProxy);
  // 【補足】プロキシがある場合だけ、HTTP/HTTPS の両方を同じプロキシに向けるエージェントを
  // プロセス全体の既定にする。以後このプロセスの fetch はすべてこのプロキシを経由する。
  if (proxyUrl) {
    const { EnvHttpProxyAgent, setGlobalDispatcher } = await loadUndici();
    setGlobalDispatcher(
      new EnvHttpProxyAgent({ httpProxy: proxyUrl, httpsProxy: proxyUrl }),
    );
  }
  return proxyUrl;
}

// 【補足】優先順位: CLI 引数 → settings.json の proxy → 環境変数 HTTPS_PROXY / https_proxy /
// HTTP_PROXY / http_proxy。|| は空文字列も「未指定」とみなして次の候補へ進む（?? とは違う点に注意）。
// normalizeProxyUrl()（packages/core/src/utils/proxyUtils.ts）は前後空白の除去とスキーム（http://）の補完を行う。
export function resolveProxyUrl(
  cliProxy?: string,
  settingsProxy?: string,
): string | undefined {
  return normalizeProxyUrl(
    cliProxy ||
      settingsProxy ||
      process.env['HTTPS_PROXY'] ||
      process.env['https_proxy'] ||
      process.env['HTTP_PROXY'] ||
      process.env['http_proxy'],
  );
}
