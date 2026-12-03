/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MCP サーバーを OAuth 付きで登録する際（`qwen mcp add` 系コマンド）に
// 必要な OAuth クライアントシークレットを取得する。シークレットをコマンドライン引数で渡すと
// シェル履歴やプロセス一覧に残ってしまうため、環境変数か、画面に表示しない対話入力で受け取る。
// 主な呼び出し元: commands/mcp/add.ts、commands/mcp/addJson.ts。

/**
 * Read an OAuth client secret:
 *   1. If the `MCP_CLIENT_SECRET` env var is set, return it.
 *   2. Otherwise, prompt interactively on a raw-mode TTY.
 *
 * Throws when no env var is set and stdin is not a TTY (e.g. in
 * non-interactive SDK / pipe invocations). Non-interactive callers should
 * set `MCP_CLIENT_SECRET` instead.
 */
// OAuth クライアントシークレットを読み取る。
// 1. 環境変数 `MCP_CLIENT_SECRET` が設定されていれば、その値を返す。
// 2. それ以外の場合は raw モードの TTY で対話的に入力を求める。
// 環境変数がなく、標準入力も TTY でない場合（非対話の SDK や
// パイプ経由の呼び出しなど）は例外を投げる。非対話の呼び出し元では
// `MCP_CLIENT_SECRET` を設定する。
export async function readClientSecret(): Promise<string> {
  const envSecret = process.env['MCP_CLIENT_SECRET'];
  if (envSecret) {
    return envSecret;
  }

  if (!process.stdin.isTTY) {
    throw new Error(
      'No TTY available to prompt for client secret. Set MCP_CLIENT_SECRET env var instead.',
    );
  }

  // 【補足】raw モード: 端末が Enter を待たず 1 キーずつ data イベントで届け、入力文字のエコー（表示）も
  // しない。これによりシークレットを画面に出さずに入力できる。Promise はコールバック型の入力処理を
  // async/await で待てる形に包むためのもの（Java の CompletableFuture を手動で complete するのに近い）。
  //  - Enter（\n / \r）: raw モードを戻しリスナーを外して resolve。
  //  - Ctrl-C（\u0003）: raw モード中は SIGINT にならないので自前で検知して reject。
  //  - Backspace（\u007F / \b）: 最後の 1 文字を削除。
  //  - それ以外: 入力に追加（貼り付けで複数文字がまとめて届いた場合もそのまま連結）。
  // `setRawMode?.(true)` の `?.` はメソッドが存在する場合だけ呼ぶオプショナルチェーン。
  return new Promise<string>((resolve, reject) => {
    process.stderr.write('Enter OAuth client secret: ');
    process.stdin.setRawMode?.(true);
    let secret = '';
    const onData = (chunk: Buffer) => {
      const c = chunk.toString();
      if (c === '\n' || c === '\r') {
        process.stdin.setRawMode?.(false);
        process.stdin.removeListener('data', onData);
        process.stderr.write('\n');
        resolve(secret);
      } else if (c === '\u0003') {
        // Ctrl-C
        // （訳）Ctrl-C が押された（入力の中止）
        process.stdin.setRawMode?.(false);
        process.stdin.removeListener('data', onData);
        reject(new Error('Cancelled'));
      } else if (c === '\u007F' || c === '\b') {
        secret = secret.slice(0, -1);
      } else {
        secret += c;
      }
    };
    process.stdin.on('data', onData);
  });
}
