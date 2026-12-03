// 【補足】このファイルの役割: デーモンから取得した診断情報（preflight と env）から、
// `/status`・`/about`・`/bug` コマンドの表示に使うシステム情報（Node/npm のバージョン、認証方式、OS、サンドボックス、プロキシ、
// メモリ使用量）を抜き出して 1 つのオブジェクトにまとめる。
// 呼び出し元: App.tsx（workspaceActions.loadPreflight() / loadEnv() の結果を渡して collectSystemInfo を呼ぶ）。
// 結果は components/messages/StatusMessage.tsx で表示される。

// 【補足】preflight（起動前チェック）結果の 1 項目。kind で種類を表し、detail に種類ごとの詳細が入る。
interface PreflightCell {
  kind: string;
  detail?: Record<string, unknown>;
}

// 【補足】環境情報の 1 項目。name / value の意味は kind によって異なる（例: platform なら name=OS 名、value=CPU アーキテクチャ）。
interface EnvCell {
  kind: string;
  name: string;
  present?: boolean;
  value?: string;
}

export interface SystemInfo {
  nodeVersion: string;
  npmVersion: string;
  authSource: string;
  platform: string;
  arch: string;
  sandbox: string;
  proxy: string;
  memoryUsage: string;
}

// 【補足】各セルを kind で振り分けて SystemInfo の該当フィールドに詰める。取得できなかった項目は
// 空文字のまま（表示側で「不明」や「なし」として扱う）。preflight / env はどちらも読み込み失敗時に
// null が渡されるので、片方だけでも埋められる分は埋める。
export function collectSystemInfo(
  preflight: { cells: PreflightCell[] } | null,
  env: { cells: EnvCell[] } | null,
): SystemInfo {
  const info: SystemInfo = {
    nodeVersion: '',
    npmVersion: '',
    authSource: '',
    platform: '',
    arch: '',
    sandbox: '',
    proxy: '',
    memoryUsage: '',
  };

  if (preflight) {
    for (const cell of preflight.cells) {
      const d = cell.detail as Record<string, string> | undefined;
      if (cell.kind === 'node_version' && d?.version) {
        info.nodeVersion = d.version;
      } else if (cell.kind === 'npm' && d?.version) {
        // 【補足】npm のバージョン文字列が "npm 10.2.0" のように接頭辞付きで来る場合があるので取り除く。
        info.npmVersion = String(d.version).replace(/^npm\s*/i, '');
      } else if (cell.kind === 'auth' && d?.source) {
        info.authSource = d.source;
      }
    }
  }

  if (env) {
    for (const cell of env.cells) {
      if (cell.kind === 'platform') {
        info.platform = cell.name;
        if (cell.value) info.arch = cell.value;
      } else if (cell.kind === 'sandbox' && cell.name === 'SANDBOX') {
        info.sandbox = cell.value || '';
      } else if (cell.kind === 'proxy' && cell.present && cell.value) {
        info.proxy = `${cell.name}: ${cell.value}`;
      } else if (cell.kind === 'memory' && cell.value) {
        info.memoryUsage = cell.value;
      }
    }
  }

  return info;
}
