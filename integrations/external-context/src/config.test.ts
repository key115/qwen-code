/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: config.ts の loadConfig()（外部コンテキスト連携の設定ファイル読み込み）の単体テスト。
// loadConfig は環境変数 QWEN_EXTERNAL_CONTEXT_CONFIG が指す JSON ファイルを読み、スキーマ検証を行い、
// 設定内の「資格情報を格納した環境変数名」（apiKeyEnv / tokenEnv / credentialEnv）から実際の値を解決して返す。
// main.ts（MCP サーバー）や auto-recall.ts（フック）の起動時に呼ばれ、ここでの失敗は起動失敗につながる。
// テストでは本物の一時ディレクトリに設定ファイルを書き、環境変数は process.env ではなく引数のオブジェクトで渡す。
// 設定の version の違い: 1 = MCP ツールによる on-demand 検索（任意で Mem0 書き込み）、2 = auto-recall フック用。
// エラーメッセージに秘密情報や環境変数名を含めないことも重要な検証対象。
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ConfigurationError, loadConfig } from './config.js';

// 【補足】テストで作った一時ディレクトリの一覧。afterEach でまとめて削除する。
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('loadConfig', () => {
  // 【補足】最小構成の v1 設定で、環境変数名（apiKeyEnv）から資格情報の値が解決され apiKey に入ること、
  // timeoutMs 省略時の既定値が 5000ms であること、write ブロックを書かなければ write プロパティ自体がないことを確認する。
  it('resolves an environment credential and the default timeout', async () => {
    const fixture = await createFixture();
    await writeConfig(fixture, {
      version: 1,
      provider: {
        type: 'mem0-platform-v3',
        apiKeyEnv: 'MEM0_API_KEY',
        appId: 'shared-repository',
      },
    });

    const config = await loadConfig({
      QWEN_EXTERNAL_CONTEXT_CONFIG: fixture.config,
      MEM0_API_KEY: 'secret-value',
    });

    expect(config.timeoutMs).toBe(5000);
    expect(config.version).toBe(1);
    expect(config.provider).toMatchObject({
      type: 'mem0-platform-v3',
      apiKeyEnv: 'MEM0_API_KEY',
      apiKey: 'secret-value',
      appId: 'shared-repository',
    });
    expect(config).not.toHaveProperty('write');
  });

  // 【補足】v1 の Mem0 プロバイダーでは write: { enabled: true } で書き込み（context_remember ツール）を有効にできる。
  it('enables writes only for a v1 Mem0 provider', async () => {
    const fixture = await createFixture();
    await writeConfig(fixture, {
      version: 1,
      write: { enabled: true },
      provider: {
        type: 'mem0-platform-v3',
        apiKeyEnv: 'MEM0_API_KEY',
        appId: 'shared-repository',
      },
    });

    await expect(
      loadConfig({
        QWEN_EXTERNAL_CONTEXT_CONFIG: fixture.config,
        MEM0_API_KEY: 'secret-value',
      }),
    ).resolves.toMatchObject({
      version: 1,
      write: { enabled: true },
      provider: { type: 'mem0-platform-v3' },
    });
  });

  // 【補足】プリセット方式の Mem0 設定（type: 'mem0' + preset）の検証。プリセット（mem0-presets.ts）ごとに
  // API の形式や必須スコープ（userId / appId など）が決まっている。provider はこの describe 内で共通に使う雛形。
  describe('versioned Mem0 provider', () => {
    const provider = {
      type: 'mem0',
      preset: 'aliyun-polardb-mysql-2026-08',
      endpoint: {
        origin: 'https://mem0.example.com:8443',
        basePath: '',
      },
      credentialEnv: 'MEM0_API_KEY',
      scope: { userId: 'fixed-user' },
    };

    // 【補足】credentialEnv の値が credential に解決され、プリセット・エンドポイント・スコープがそのまま保持されることを確認する。
    it('resolves the credential, preset, endpoint, and fixed scope', async () => {
      const fixture = await createFixture();
      await writeConfig(fixture, { version: 1, provider });

      await expect(
        loadConfig({
          QWEN_EXTERNAL_CONTEXT_CONFIG: fixture.config,
          MEM0_API_KEY: 'secret-value',
        }),
      ).resolves.toMatchObject({
        version: 1,
        provider: {
          type: 'mem0',
          preset: 'aliyun-polardb-mysql-2026-08',
          endpoint: {
            origin: 'https://mem0.example.com:8443',
            basePath: '',
          },
          credential: 'secret-value',
          scope: { userId: 'fixed-user' },
        },
      });
    });

    // 【補足】直接インポート（direct import、Mem0 側で LLM 推論なしに保存する API）を持つプリセットなら書き込みを有効にできる。
    it('enables writes for a version 1 Mem0 preset with direct import', async () => {
      const fixture = await createFixture();
      await writeConfig(fixture, {
        version: 1,
        write: { enabled: true },
        provider,
      });

      await expect(
        loadConfig({
          QWEN_EXTERNAL_CONTEXT_CONFIG: fixture.config,
          MEM0_API_KEY: 'secret-value',
        }),
      ).resolves.toMatchObject({
        version: 1,
        write: { enabled: true },
        provider: { type: 'mem0' },
      });
    });

    // 【補足】ループバック（127.0.0.1 など）以外への平文 HTTP は、allowInsecureHttp: true を明示した場合だけ許可される。
    // 資格情報が平文でネットワークを流れる危険を管理者が意識して選ぶための仕組み。
    it('loads a non-loopback HTTP origin only with allowInsecureHttp', async () => {
      const fixture = await createFixture();
      await writeConfig(fixture, {
        version: 1,
        provider: {
          ...provider,
          endpoint: {
            origin: 'http://192.0.2.1:8080',
            basePath: '/mem0',
            allowInsecureHttp: true,
          },
        },
      });

      await expect(
        loadConfig({
          QWEN_EXTERNAL_CONTEXT_CONFIG: fixture.config,
          MEM0_API_KEY: 'secret-value',
        }),
      ).resolves.toMatchObject({
        provider: {
          type: 'mem0',
          endpoint: { basePath: '/mem0', allowInsecureHttp: true },
        },
      });
    });

    // 【補足】プリセットが要求するスコープ（ここでは userId）が欠け、使われないスコープ（appId）が指定されていればエラー。
    // スコープは検索・保存対象の絞り込みに使うので、誤設定のまま動かすと別の記憶領域を参照しかねない。
    it('rejects missing required and unused scope values for a preset', async () => {
      const fixture = await createFixture();
      await writeConfig(fixture, {
        version: 1,
        provider: {
          ...provider,
          scope: { appId: 'unused-app' },
        },
      });

      await expect(
        loadConfig({
          QWEN_EXTERNAL_CONTEXT_CONFIG: fixture.config,
          MEM0_API_KEY: 'secret-value',
        }),
      ).rejects.toThrow('External context Mem0 scope is invalid.');
    });

    // 【補足】Platform V3 プリセットでは appId だけが必須スコープになることを確認する。
    it('requires only appId for the Platform V3 preset', async () => {
      const fixture = await createFixture();
      await writeConfig(fixture, {
        version: 1,
        provider: {
          ...provider,
          preset: 'mem0-platform-v3',
          scope: { appId: 'fixed-app' },
        },
      });

      await expect(
        loadConfig({
          QWEN_EXTERNAL_CONTEXT_CONFIG: fixture.config,
          MEM0_API_KEY: 'secret-value',
        }),
      ).resolves.toMatchObject({
        provider: {
          type: 'mem0',
          preset: 'mem0-platform-v3',
          scope: { appId: 'fixed-app' },
        },
      });
    });
  });

  // 【補足】書き込みは Mem0 プロバイダー専用。Generic HTTP では資格情報の有無に関わらず（環境変数解決より先に）拒否されること、
  // v2（auto-recall）設定では write フィールド自体がスキーマ外として拒否されることを確認する。
  it('rejects writes for Generic HTTP and v2 configurations', async () => {
    const fixture = await createFixture();
    await writeConfig(fixture, {
      version: 1,
      write: { enabled: true },
      provider: {
        type: 'generic-http-search-v1',
        baseUrl: 'https://context.example.com',
        tokenEnv: 'CONTEXT_TOKEN',
      },
    });
    await expect(
      loadConfig({
        QWEN_EXTERNAL_CONTEXT_CONFIG: fixture.config,
        CONTEXT_TOKEN: 'secret-value',
      }),
    ).rejects.toThrow(
      'External context memory writes require a Mem0 provider.',
    );
    await expect(
      loadConfig({
        QWEN_EXTERNAL_CONTEXT_CONFIG: fixture.config,
      }),
    ).rejects.toThrow(
      'External context memory writes require a Mem0 provider.',
    );

    await writeConfig(fixture, {
      version: 2,
      write: { enabled: true },
      autoRecall: { repositoryRoot: fixture.root },
      provider: {
        type: 'mem0-platform-v3',
        apiKeyEnv: 'MEM0_API_KEY',
        appId: 'shared-repository',
      },
    });
    await expect(
      loadConfig({
        QWEN_EXTERNAL_CONTEXT_CONFIG: fixture.config,
        MEM0_API_KEY: 'secret-value',
      }),
    ).rejects.toThrow('External context config is invalid.');
  });

  // 【補足】write ブロックは { enabled: true } 以外を許さない厳格な検証。enabled: false や未知のキー、空オブジェクトもエラー。
  // 「無効化したつもりの書き方」を曖昧に受け入れないための設計。%# はテスト名にケース番号を埋め込む指定。
  it.each([{ enabled: false }, { enabled: true, mode: 'unsafe' }, {}])(
    'strictly validates the v1 write block %#',
    async (write) => {
      const fixture = await createFixture();
      await writeConfig(fixture, {
        version: 1,
        write,
        provider: {
          type: 'mem0-platform-v3',
          apiKeyEnv: 'MEM0_API_KEY',
          appId: 'shared-repository',
        },
      });

      await expect(
        loadConfig({
          QWEN_EXTERNAL_CONTEXT_CONFIG: fixture.config,
          MEM0_API_KEY: 'secret-value',
        }),
      ).rejects.toThrow('External context config is invalid.');
    },
  );

  // 【補足】未対応の version（3）は ConfigurationError（config.ts 独自のエラー型）になることを確認する。
  it('rejects unsupported config versions', async () => {
    const fixture = await createFixture();
    await writeConfig(fixture, {
      version: 3,
      provider: {
        type: 'mem0-platform-v3',
        apiKeyEnv: 'MEM0_API_KEY',
        appId: 'shared-repository',
      },
    });

    await expect(
      loadConfig({
        QWEN_EXTERNAL_CONTEXT_CONFIG: fixture.config,
        MEM0_API_KEY: 'secret-value',
      }),
    ).rejects.toThrow(ConfigurationError);
  });

  // 【補足】v2 設定ではリポジトリルートを realpath で正規化して返し、autoRecall.timeoutMs の既定値が 1500ms であることを確認する。
  // 全体の timeoutMs（4000）とは別の、フック用の短いタイムアウト。
  it('loads a v2 auto-recall config and canonicalizes its root', async () => {
    const fixture = await createFixture();
    const repositoryRoot = join(fixture.root, 'repository');
    await mkdir(repositoryRoot);
    await writeConfig(fixture, {
      version: 2,
      timeoutMs: 4000,
      autoRecall: { repositoryRoot },
      provider: {
        type: 'generic-http-search-v1',
        baseUrl: 'https://context.example.com',
        tokenEnv: 'CONTEXT_TOKEN',
      },
    });

    await expect(
      loadConfig({
        QWEN_EXTERNAL_CONTEXT_CONFIG: fixture.config,
        CONTEXT_TOKEN: 'secret-value',
      }),
    ).resolves.toMatchObject({
      version: 2,
      timeoutMs: 4000,
      autoRecall: {
        repositoryRoot: await realpath(repositoryRoot),
        timeoutMs: 1500,
      },
    });
  });

  // 【補足】リポジトリルートがシンボリックリンクでも、リンク先の実体パスに解決されることを確認する（Windows ではスキップ）。
  // 後で cwd がルート配下かを判定するときに、実体パス同士で比較できるようにするため。
  it.skipIf(process.platform === 'win32')(
    'resolves a symlinked v2 repository root',
    async () => {
      const fixture = await createFixture();
      const repositoryRoot = join(fixture.root, 'repository');
      const repositoryLink = join(fixture.root, 'repository-link');
      await mkdir(repositoryRoot);
      await symlink(repositoryRoot, repositoryLink, 'dir');
      await writeConfig(fixture, {
        version: 2,
        autoRecall: { repositoryRoot: repositoryLink },
        provider: {
          type: 'mem0-platform-v3',
          apiKeyEnv: 'MEM0_API_KEY',
          appId: 'shared-repository',
        },
      });

      await expect(
        loadConfig({
          QWEN_EXTERNAL_CONTEXT_CONFIG: fixture.config,
          MEM0_API_KEY: 'secret-value',
        }),
      ).resolves.toMatchObject({
        autoRecall: { repositoryRoot: await realpath(repositoryRoot) },
      });
    },
  );

  // 【補足】相対パス、ファイルシステムのルート（/ など）、Windows のドライブルートはリポジトリルートとして拒否する。
  // ルート全体を許すと、どのディレクトリからでも自動検索が動いてしまうため。
  it.each([
    ['relative root', 'relative'],
    ['filesystem root', parse(tmpdir()).root],
    ['Windows drive root', 'C:\\'],
  ])('rejects a v2 %s', async (_name, repositoryRoot) => {
    const fixture = await createFixture();
    await writeConfig(fixture, {
      version: 2,
      autoRecall: { repositoryRoot },
      provider: {
        type: 'mem0-platform-v3',
        apiKeyEnv: 'MEM0_API_KEY',
        appId: 'shared-repository',
      },
    });

    await expect(
      loadConfig({
        QWEN_EXTERNAL_CONTEXT_CONFIG: fixture.config,
        MEM0_API_KEY: 'secret-value',
      }),
    ).rejects.toThrow('External context repository root is invalid.');
  });

  // 【補足】存在しないパスや、ディレクトリではなくファイルを指すパスも拒否されることを確認する。
  it('rejects a missing or non-directory v2 repository root', async () => {
    const fixture = await createFixture();
    const file = join(fixture.root, 'not-a-directory');
    await writeFile(file, 'content');

    for (const repositoryRoot of [join(fixture.root, 'missing'), file]) {
      await writeConfig(fixture, {
        version: 2,
        autoRecall: { repositoryRoot },
        provider: {
          type: 'mem0-platform-v3',
          apiKeyEnv: 'MEM0_API_KEY',
          appId: 'shared-repository',
        },
      });

      await expect(
        loadConfig({
          QWEN_EXTERNAL_CONTEXT_CONFIG: fixture.config,
          MEM0_API_KEY: 'secret-value',
        }),
      ).rejects.toThrow('External context repository root is invalid.');
    }
  });

  // 【補足】auto-recall のタイムアウトは 1〜5000ms の範囲。範囲外（0, 5001）は拒否、境界値（1, 5000）は受理されることを次のテストと合わせて確認する。
  it.each([0, 5001])('rejects v2 auto-recall timeout %s', async (timeoutMs) => {
    const fixture = await createFixture();
    await writeConfig(fixture, {
      version: 2,
      autoRecall: {
        repositoryRoot: fixture.root,
        timeoutMs,
      },
      provider: {
        type: 'mem0-platform-v3',
        apiKeyEnv: 'MEM0_API_KEY',
        appId: 'shared-repository',
      },
    });

    await expect(
      loadConfig({
        QWEN_EXTERNAL_CONTEXT_CONFIG: fixture.config,
        MEM0_API_KEY: 'secret-value',
      }),
    ).rejects.toThrow('External context config is invalid.');
  });

  it.each([1, 5000])('accepts v2 auto-recall timeout %s', async (timeoutMs) => {
    const fixture = await createFixture();
    await writeConfig(fixture, {
      version: 2,
      autoRecall: {
        repositoryRoot: fixture.root,
        timeoutMs,
      },
      provider: {
        type: 'mem0-platform-v3',
        apiKeyEnv: 'MEM0_API_KEY',
        appId: 'shared-repository',
      },
    });

    await expect(
      loadConfig({
        QWEN_EXTERNAL_CONTEXT_CONFIG: fixture.config,
        MEM0_API_KEY: 'secret-value',
      }),
    ).resolves.toMatchObject({
      autoRecall: { timeoutMs },
    });
  });

  // 【補足】autoRecall ブロックに未知のフィールドがあれば拒否する（タイプミスの見落とし防止）。
  it('strictly validates v2 auto-recall fields', async () => {
    const fixture = await createFixture();
    await writeConfig(fixture, {
      version: 2,
      autoRecall: {
        repositoryRoot: fixture.root,
        extra: true,
      },
      provider: {
        type: 'mem0-platform-v3',
        apiKeyEnv: 'MEM0_API_KEY',
        appId: 'shared-repository',
      },
    });

    await expect(
      loadConfig({
        QWEN_EXTERNAL_CONTEXT_CONFIG: fixture.config,
        MEM0_API_KEY: 'secret-value',
      }),
    ).rejects.toThrow('External context config is invalid.');
  });

  // 【補足】設定のトップレベルに未知のフィールドがあっても拒否する。
  it('rejects unknown config fields', async () => {
    const fixture = await createFixture();
    await writeConfig(fixture, {
      version: 1,
      extra: true,
      provider: {
        type: 'mem0-platform-v3',
        apiKeyEnv: 'MEM0_API_KEY',
        appId: 'shared-repository',
      },
    });

    await expect(
      loadConfig({
        QWEN_EXTERNAL_CONTEXT_CONFIG: fixture.config,
        MEM0_API_KEY: 'secret-value',
      }),
    ).rejects.toThrow(ConfigurationError);
  });

  // 【補足】設定ファイルのパスは絶対パス必須。相対パスだと起動時のカレントディレクトリ次第で別のファイルを読んでしまうため。
  it('requires an absolute config path', async () => {
    await expect(
      loadConfig({
        QWEN_EXTERNAL_CONTEXT_CONFIG: 'relative-config.json',
      }),
    ).rejects.toThrow(
      'QWEN_EXTERNAL_CONTEXT_CONFIG must name an absolute file path.',
    );
  });

  // 【補足】Object.create() でプロトタイプ側にだけ QWEN_EXTERNAL_CONTEXT_CONFIG を持つオブジェクトを作り、
  // loadConfig が「自身のプロパティ（own property）」だけを見ていることを確認する。プロトタイプ汚染による
  // 設定差し替えを防ぐための検証。
  it('does not read an inherited config path', async () => {
    const fixture = await createFixture();
    const env = Object.create({
      QWEN_EXTERNAL_CONTEXT_CONFIG: fixture.config,
    }) as NodeJS.ProcessEnv;

    await expect(loadConfig(env)).rejects.toThrow(
      'QWEN_EXTERNAL_CONTEXT_CONFIG must name an absolute file path.',
    );
  });

  // 【補足】資格情報の環境変数が未設定のとき、エラーメッセージに環境変数名（HIGHLY_SENSITIVE_TOKEN）を含めず、
  // 固定の文言だけを出すことを確認する。メッセージはログやモデルに見える可能性があるため。
  it('does not expose a missing credential name or secret config data', async () => {
    const fixture = await createFixture();
    await writeConfig(fixture, {
      version: 1,
      provider: {
        type: 'generic-http-search-v1',
        baseUrl: 'https://context.example.com',
        tokenEnv: 'HIGHLY_SENSITIVE_TOKEN',
      },
    });

    let message = '';
    try {
      await loadConfig({
        QWEN_EXTERNAL_CONTEXT_CONFIG: fixture.config,
      });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).not.toContain('HIGHLY_SENSITIVE_TOKEN');
    expect(message).toBe(
      'Configured external context credential is unavailable.',
    );
  });

  // 【補足】環境変数の値が `${CONTEXT_TOKEN}` のような未展開のプレースホルダーのままなら、資格情報なしとして扱う。
  // 設定の展開漏れに気づかず、そのまま認証ヘッダーとして送ってしまうのを防ぐ。
  it('rejects an unresolved credential placeholder', async () => {
    const fixture = await createFixture();
    await writeConfig(fixture, {
      version: 1,
      provider: {
        type: 'generic-http-search-v1',
        baseUrl: 'https://context.example.com',
        tokenEnv: 'CONTEXT_TOKEN',
      },
    });

    await expect(
      loadConfig({
        QWEN_EXTERNAL_CONTEXT_CONFIG: fixture.config,
        CONTEXT_TOKEN: '${CONTEXT_TOKEN}',
      }),
    ).rejects.toThrow('Configured external context credential is unavailable.');
  });

  // 【補足】tokenEnv に __proto__ / constructor / toString のような Object.prototype 由来の名前を指定されても、
  // 継承されたプロパティを資格情報として扱わないことを確認する（own property のみ参照）。
  it.each(['__proto__', 'constructor', 'toString'])(
    'does not treat inherited %s as a credential',
    async (tokenEnv) => {
      const fixture = await createFixture();
      await writeConfig(fixture, {
        version: 1,
        provider: {
          type: 'generic-http-search-v1',
          baseUrl: 'https://context.example.com',
          tokenEnv,
        },
      });

      await expect(
        loadConfig({
          QWEN_EXTERNAL_CONTEXT_CONFIG: fixture.config,
        }),
      ).rejects.toThrow(
        'Configured external context credential is unavailable.',
      );
    },
  );

  // 【補足】ツール検索（v1）の timeoutMs は上限 30 秒までなら受け付ける。
  it('accepts a bounded tool search timeout', async () => {
    const fixture = await createFixture();
    await writeConfig(fixture, {
      version: 1,
      timeoutMs: 15_000,
      provider: {
        type: 'generic-http-search-v1',
        baseUrl: 'https://context.example.com',
        tokenEnv: 'CONTEXT_TOKEN',
      },
    });

    await expect(
      loadConfig({
        QWEN_EXTERNAL_CONTEXT_CONFIG: fixture.config,
        CONTEXT_TOKEN: 'secret-value',
      }),
    ).resolves.toMatchObject({ timeoutMs: 15_000 });
  });

  // 【補足】30 秒を超えるタイムアウトは拒否する。MCP ツール呼び出しが長時間ブロックされるのを防ぐ。
  it('rejects provider timeouts above the thirty-second ceiling', async () => {
    const fixture = await createFixture();
    await writeConfig(fixture, {
      version: 1,
      timeoutMs: 30_001,
      provider: {
        type: 'mem0-platform-v3',
        apiKeyEnv: 'MEM0_API_KEY',
        appId: 'shared-repository',
      },
    });

    await expect(
      loadConfig({
        QWEN_EXTERNAL_CONTEXT_CONFIG: fixture.config,
        MEM0_API_KEY: 'secret-value',
      }),
    ).rejects.toThrow('External context config is invalid.');
  });
});

// 【補足】一時ディレクトリと、その中の設定ファイルパスを用意するヘルパー（ファイルはまだ作らない）。
async function createFixture() {
  const root = await mkdtemp(join(tmpdir(), 'external-context-config-'));
  temporaryDirectories.push(root);
  return {
    root,
    config: join(root, 'config.json'),
  };
}

// 【補足】任意の値を JSON にして設定ファイルへ書き込むヘルパー。不正な設定を試すため引数は unknown 型にしている。
// `Awaited<ReturnType<typeof createFixture>>` は「createFixture の戻り値 Promise の中身の型」を取り出す TS の型演算。
async function writeConfig(
  fixture: Awaited<ReturnType<typeof createFixture>>,
  value: unknown,
) {
  await writeFile(fixture.config, JSON.stringify(value));
}
