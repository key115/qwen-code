import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
// E2E fixtures use the repository's build dependency.
// E2E フィクスチャはリポジトリのビルド用依存パッケージ（esbuild）を使う。
// 【補足】web-shell の package.json に宣言の無い依存を import するため、下の行で lint を抑止している。
// eslint-disable-next-line import/no-extraneous-dependencies
import { build } from 'esbuild';

// 【補足】このファイルの役割: Generated UI（MCP App として配信される生成 UI）の E2E 用に、
// CLI の MCP App サンドボックスサーバーをテスト内で起動するヘルパー。
// generated-ui.continue.spec.ts と generated-ui.retention.spec.ts から呼ばれる。
// 手順:
//   1. integrations/generated-ui/dist/app.html（ビルド済みの生成 UI 本体）を読み込む
//   2. packages/cli/src/serve/mcp-app-sandbox.ts の mountMcpAppSandbox を express アプリに載せる
//      小さなエントリを esbuild で 1 ファイルの ESM にバンドルする（TS ソースを直接実行するため）
//   3. 一時ディレクトリに書き出して動的 import し、127.0.0.1 の空きポートでサーバーを起動する
//   4. close() でサーバー停止と一時ディレクトリ削除を行う（try/finally で削除を保証）
// banner で createRequire 由来の require を定義しているのは、ESM バンドル内の CommonJS 依存
// （express など）が require を使えるようにするため。
// import.meta.url から 5 階層上がってリポジトリのルートを指す。
const root = new URL('../../../../../', import.meta.url);

export async function startGeneratedUiSandbox() {
  const appHtml = await readFile(
    new URL('integrations/generated-ui/dist/app.html', root),
    'utf8',
  );
  const require = createRequire(new URL('packages/cli/package.json', root));
  const fixture = await build({
    stdin: {
      resolveDir: fileURLToPath(root),
      contents: `
        import express from ${JSON.stringify(require.resolve('express'))};
        import { mountMcpAppSandbox } from './packages/cli/src/serve/mcp-app-sandbox.ts';
        export { createShowResult } from './integrations/generated-ui/src/contracts.ts';
        export async function startSandbox() {
          const app = express();
          const dispose = mountMcpAppSandbox(app);
          const server = await new Promise((resolve) => {
            const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
          });
          return {
            url: 'http://127.0.0.1:' + server.address().port,
            async close() {
              dispose();
              server.closeAllConnections();
              await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
            },
          };
        }
      `,
    },
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    banner: {
      js: `import { createRequire } from 'node:module'; const require = createRequire(${JSON.stringify(fileURLToPath(new URL('packages/cli/package.json', root)))});`,
    },
  });
  const directory = await mkdtemp(join(tmpdir(), 'generated-ui-e2e-'));
  const fixturePath = join(directory, 'sandbox.mjs');
  await writeFile(fixturePath, fixture.outputFiles[0].text);
  const helpers = (await import(pathToFileURL(fixturePath).href)) as {
    createShowResult(
      document: Record<string, unknown>,
    ): Record<string, unknown>;
    startSandbox(): Promise<{ url: string; close(): Promise<void> }>;
  };
  const sandbox = await helpers.startSandbox();
  return {
    appHtml,
    createShowResult: helpers.createShowResult,
    url: sandbox.url,
    async close() {
      try {
        await sandbox.close();
      } finally {
        await rm(directory, { recursive: true });
      }
    },
  };
}
