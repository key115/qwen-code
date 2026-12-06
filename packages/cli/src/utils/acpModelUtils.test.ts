/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { AuthType, type Config } from '@qwen-code/qwen-code-core';
import {
  buildAcpModelOptions,
  getCurrentAcpModelId,
  isInlineModelOverrideAllowed,
  parseAcpBaseModelId,
  parseAcpModelOption,
  publicProviderBaseUrl,
  resolveAcpModelOption,
  resolveAcpFastModelSelector,
  sanitizeProviderBaseUrl,
} from './acpModelUtils.js';

// 【補足】このファイルの役割: acpModelUtils.ts の単体テスト。
// acpModelUtils.ts は ACP（IDE 連携プロトコル）クライアントに見せる「モデル選択肢の ID」を作る/解釈する。
// 主な利用元: acp-integration/acpAgent.ts、acp-integration/session/Session.ts、ui/commands/modelCommand.ts。
// ID の基本形式は `${modelId}(${authType})`（例: `qwen3(openai)`）。同じ ID+authType が複数の
// プロバイダー（baseUrl 違いなど）に存在すると区別できないため、その場合だけ
// `qwen-route:v1:<ハッシュ>` という不透明（opaque）な ID を割り当てる。
// テストの重点:
//   - 表示順の並べ替えと、入力配列を破壊しないこと
//   - 衝突時の不透明 ID が一意・安定で、URL 内の秘密情報（ユーザー名/パスワード/クエリ）を含まず、影響も受けないこと
//   - baseUrl から認証情報を除去する sanitizeProviderBaseUrl / publicProviderBaseUrl の安全性
//   - インラインのモデル上書き（modelOverride）が同じプロバイダーに限って許可されること

describe('acpModelUtils', () => {
  // 【補足】サブスクリプション（QWEN_SUBSCRIPTION）のモデルが先頭にゲートウェイ（入力）順のまま並び、
  // その後に旧 OAuth、実行時モデル（runtime）、API キー系が続くことを確認する。
  // 併せて (1) 元の配列が変更されないこと、(2) 実行時モデルは runtimeSnapshotId を ID に使うこと、
  // (3) 同じ id 'qwen3.8-max' でも authType が違えば別の選択肢として解決できることも検証する。
  it('keeps subscription models in gateway order without changing routes or input', () => {
    const models = [
      {
        id: 'runtime',
        label: 'Runtime',
        authType: AuthType.USE_OPENAI,
        isRuntimeModel: true,
        runtimeSnapshotId: '$runtime|openai|runtime',
      },
      { id: 'api-first', label: 'API first', authType: AuthType.USE_ANTHROPIC },
      {
        id: 'coder-model',
        label: 'Legacy OAuth',
        authType: AuthType.QWEN_OAUTH,
      },
      {
        id: 'qwen4',
        label: 'Qwen4',
        authType: AuthType.QWEN_SUBSCRIPTION,
      },
      {
        id: 'qwen3.8-flash',
        label: 'Flash',
        authType: AuthType.QWEN_SUBSCRIPTION,
      },
      { id: 'qwen3.8-max', label: 'Max', authType: AuthType.QWEN_SUBSCRIPTION },
      {
        id: 'future-second',
        label: 'Future second',
        authType: AuthType.QWEN_SUBSCRIPTION,
      },
      { id: 'qwen3.8-max', label: 'API Max', authType: AuthType.USE_OPENAI },
    ];
    const original = [...models];
    const options = buildAcpModelOptions(models);
    expect(options.map(({ model }) => model.label)).toEqual([
      'Qwen4',
      'Flash',
      'Max',
      'Future second',
      'Legacy OAuth',
      'Runtime',
      'API first',
      'API Max',
    ]);
    expect(models).toEqual(original);
    expect(
      getCurrentAcpModelId(
        options,
        '$runtime|openai|runtime',
        AuthType.USE_OPENAI,
      ),
    ).toBe('$runtime|openai|runtime(openai)');
    expect(
      resolveAcpModelOption('qwen3.8-max(qwen-subscription)', models),
    ).toMatchObject({
      modelId: 'qwen3.8-max',
      authType: AuthType.QWEN_SUBSCRIPTION,
    });
    expect(resolveAcpModelOption('qwen3.8-max(openai)', models)).toMatchObject({
      modelId: 'qwen3.8-max',
      authType: AuthType.USE_OPENAI,
    });
  });

  // 【補足】サブスクリプションのモデルが実行時モデルしかない（正規のメンバーシップカタログが無い）場合は、
  // 並べ替えをせず入力順のまま返すことを確認する。
  it('preserves ordering without an authorized membership catalog', () => {
    const models = [
      { id: 'api', label: 'API', authType: AuthType.USE_OPENAI },
      {
        id: 'qwen3.8-max',
        label: 'Runtime Max',
        authType: AuthType.QWEN_SUBSCRIPTION,
        isRuntimeModel: true,
        runtimeSnapshotId: '$runtime|qwen-subscription|max',
      },
      {
        id: 'coder-model',
        label: 'Legacy OAuth',
        authType: AuthType.QWEN_OAUTH,
      },
    ];
    expect(buildAcpModelOptions(models).map(({ model }) => model)).toEqual(
      models,
    );
  });

  // 【補足】it.each は同じテストを引数を変えて繰り返す（JUnit の @ParameterizedTest 相当、%s に値が入る）。
  // サブスクリプションのモデルが 1 つしか無いとき、既知の他モデルを勝手に補って選択肢に足さないことを確認する。
  it.each(['qwen3.8-max', 'qwen3.8-flash', 'future-model'])(
    'does not invent missing membership models when only %s is available',
    (id) => {
      const models = [
        { id: 'api', label: 'API', authType: AuthType.USE_OPENAI },
        { id, label: 'Membership', authType: AuthType.QWEN_SUBSCRIPTION },
      ];
      expect(buildAcpModelOptions(models).map(({ model }) => model.id)).toEqual(
        [id, 'api'],
      );
    },
  );

  // 【補足】resolveAcpFastModelSelector()（ACP から「高速モデル（fast model）」を選んだときの内部セレクター生成）の検証。
  // - 戻り値は `${authType}:${id}\0${registryBaseUrl}` 形式。\0（NUL 文字）はエンドポイントとの区切りで、
  //   秘密情報入りの URL も内部用には失わずに保持する（ACP に見せる ID 側には含めない）。
  // - QWEN_OAUTH はエンドポイントが固定なので URL 部分を付けない。
  // - 古い不透明 ID・vision 専用モデル・実行時モデルは高速モデルに使えないので null。
  it('resolves fast-model ACP rows without exposing or losing endpoint identity', () => {
    const privateUrl = 'https://user:secret@two.example/v1?token=value';
    const models = [
      {
        id: 'shared',
        label: 'First',
        authType: AuthType.USE_OPENAI,
        registryBaseUrl: 'https://one.example/v1',
      },
      {
        id: 'shared',
        label: 'Second',
        authType: AuthType.USE_OPENAI,
        registryBaseUrl: privateUrl,
      },
      { id: 'implicit', label: 'Implicit', authType: AuthType.USE_OPENAI },
      { id: 'oauth', label: 'OAuth', authType: AuthType.QWEN_OAUTH },
      {
        id: 'vision',
        label: 'Vision only',
        authType: AuthType.USE_OPENAI,
        visionOnly: true,
      },
      {
        id: 'runtime',
        label: 'Runtime',
        authType: AuthType.USE_OPENAI,
        isRuntimeModel: true,
      },
    ];
    const second = buildAcpModelOptions(models)[1]!.modelId;
    expect(resolveAcpFastModelSelector(second, models)).toBe(
      `openai:shared\0${privateUrl}`,
    );
    expect(resolveAcpFastModelSelector('implicit(openai)', models)).toBe(
      'openai:implicit\0',
    );
    expect(resolveAcpFastModelSelector('oauth(qwen-oauth)', models)).toBe(
      'qwen-oauth:oauth',
    );
    for (const input of [
      'qwen-route:v1:stale',
      'vision(openai)',
      'runtime(openai)',
    ]) {
      expect(resolveAcpFastModelSelector(input, models)).toBeNull();
    }
  });

  // 【補足】同じ id+authType のモデルが 2 つある（衝突する）ときだけ `qwen-route:v1:` の不透明 ID を使い、
  // 一意なモデルは通常の `id(authType)` 形式のままであることを確認する。さらに:
  //   - ID の文字列に 'secret' が含まれない（ACP クライアントへ秘密情報を漏らさない）
  //   - 不透明 ID から元の baseUrl（秘密情報込み）を復元できる
  //   - getCurrentAcpModelId() が現在の baseUrl から正しい不透明 ID を逆引きできる
  //   - 配列の順序を逆にしても同じモデルには同じ ID が付く（順序に依存しない安定した ID）
  it('uses opaque ids only to disambiguate colliding model routes', () => {
    const models = [
      {
        id: 'shared-model',
        label: 'Provider One',
        authType: AuthType.USE_OPENAI,
        baseUrl: 'https://one.example/v1',
        registryBaseUrl: 'https://one.example/v1',
      },
      {
        id: 'shared-model',
        label: 'Provider Two',
        authType: AuthType.USE_OPENAI,
        baseUrl: 'https://user:secret@two.example/v1?token=value',
        registryBaseUrl: 'https://user:secret@two.example/v1?token=value',
      },
      {
        id: 'unique-model',
        label: 'Unique',
        authType: AuthType.USE_OPENAI,
        baseUrl: 'https://three.example/v1',
        registryBaseUrl: 'https://three.example/v1',
      },
    ];

    const options = buildAcpModelOptions(models);
    const [first, second, unique] = options;

    expect(first?.modelId).toMatch(/^qwen-route:v1:/);
    expect(second?.modelId).toMatch(/^qwen-route:v1:/);
    expect(first?.modelId).not.toBe(second?.modelId);
    expect(unique?.modelId).toBe(`unique-model(${AuthType.USE_OPENAI})`);
    expect(options.map((option) => option.modelId).join(' ')).not.toContain(
      'secret',
    );
    expect(resolveAcpModelOption(second!.modelId, models)).toMatchObject({
      modelId: 'shared-model',
      authType: AuthType.USE_OPENAI,
      baseUrl: 'https://user:secret@two.example/v1?token=value',
    });
    expect(
      getCurrentAcpModelId(
        options,
        'shared-model',
        AuthType.USE_OPENAI,
        'https://user:secret@two.example/v1?token=value',
      ),
    ).toBe(second?.modelId);
    expect(
      buildAcpModelOptions([...models].reverse()).find(
        (option) =>
          option.model.baseUrl ===
          'https://user:secret@two.example/v1?token=value',
      )?.modelId,
    ).toBe(second?.modelId);
  });

  // 【補足】label まで同じでエンドポイントだけが違う 2 モデルでも、不透明 ID が別々になり、
  // それぞれ正しい baseUrl に解決でき、順序を入れ替えても ID が変わらないことを確認する。
  it('keeps opaque ids unique when colliding routes have identical metadata', () => {
    const models = [
      {
        id: 'shared-model',
        label: 'shared-model',
        authType: AuthType.USE_OPENAI,
        baseUrl: 'https://one.example/v1',
        registryBaseUrl: 'https://one.example/v1',
      },
      {
        id: 'shared-model',
        label: 'shared-model',
        authType: AuthType.USE_OPENAI,
        baseUrl: 'https://two.example/v1',
        registryBaseUrl: 'https://two.example/v1',
      },
    ];

    const options = buildAcpModelOptions(models);

    expect(new Set(options.map((option) => option.modelId))).toHaveLength(2);
    expect(resolveAcpModelOption(options[0]!.modelId, models)?.baseUrl).toBe(
      'https://one.example/v1',
    );
    expect(resolveAcpModelOption(options[1]!.modelId, models)?.baseUrl).toBe(
      'https://two.example/v1',
    );
    const reversed = buildAcpModelOptions([...models].reverse());
    expect(
      reversed.find(
        (option) => option.model.baseUrl === 'https://one.example/v1',
      )?.modelId,
    ).toBe(options[0]?.modelId);
  });

  // 【補足】不透明 ID のハッシュ元は「認証情報を除いたエンドポイント」であることを確認する。
  // - パスが変われば ID も変わる（別のエンドポイントとして扱う）
  // - URL にユーザー名・パスワード・クエリ（トークン）を足しても ID は変わらない
  //   （API キーをローテーションしても、クライアントが保存したモデル選択が無効にならない）
  it('binds opaque ids to credential-free endpoint identity', () => {
    const makeModels = (suffix: string) => [
      {
        id: 'shared-model',
        label: 'Provider One',
        authType: AuthType.USE_OPENAI,
        baseUrl: `https://one.example/${suffix}`,
        registryBaseUrl: `https://one.example/${suffix}`,
      },
      {
        id: 'shared-model',
        label: 'Provider Two',
        authType: AuthType.USE_OPENAI,
        baseUrl: `https://two.example/${suffix}`,
        registryBaseUrl: `https://two.example/${suffix}`,
      },
    ];

    expect(
      buildAcpModelOptions(makeModels('first')).map((option) => option.modelId),
    ).not.toEqual(
      buildAcpModelOptions(makeModels('changed')).map(
        (option) => option.modelId,
      ),
    );

    const withSecrets = makeModels('first').map((model, index) => ({
      ...model,
      baseUrl: model.baseUrl
        .replace('https://', `https://user:secret-${index}@`)
        .concat(`?token=${index}`),
      registryBaseUrl: model.registryBaseUrl
        .replace('https://', `https://user:secret-${index}@`)
        .concat(`?token=${index}`),
    }));
    expect(
      buildAcpModelOptions(withSecrets).map((option) => option.modelId),
    ).toEqual(
      buildAcpModelOptions(makeModels('first')).map((option) => option.modelId),
    );
  });

  // 【補足】秘密情報部分（ユーザー情報・クエリ）だけが違う 2 モデルは、公開できる情報では区別できない。
  // ID を秘密情報から作ると漏洩につながるため、ここでは例外を投げて設定の修正（名前・envKey・
  // 公開エンドポイントのいずれかを変える）を促すことを確認する。
  it('rejects colliding routes that differ only by secret URL parts', () => {
    const models = ['one', 'two'].map((token) => ({
      id: 'shared-model',
      label: 'Shared',
      authType: AuthType.USE_OPENAI,
      envKey: 'SHARED_KEY',
      baseUrl: `https://user:${token}@api.example/v1?token=${token}`,
      registryBaseUrl: `https://user:${token}@api.example/v1?token=${token}`,
    }));

    expect(() => buildAcpModelOptions(models)).toThrow(
      'need distinct names, envKey values, or public endpoints',
    );
  });

  // 【補足】registryBaseUrl（設定に明示された URL）が無いモデルと、同じ URL を明示したモデルを別ルートとして扱うことを確認する。
  // baseUrl は既定値が解決された結果に過ぎないので、ルートの識別には使わない。
  // getCurrentAcpModelId() の第 4 引数: null は「URL 明示なし」、URL は「その URL を明示」を意味し、
  // どれにも一致しない URL なら素の modelId を返す。
  it('keeps resolved defaults separate from the registry route key', () => {
    const models = [
      {
        id: 'shared-model',
        label: 'Default Route',
        authType: AuthType.USE_OPENAI,
        baseUrl: 'https://default.example/v1',
      },
      {
        id: 'shared-model',
        label: 'Explicit Route',
        authType: AuthType.USE_OPENAI,
        baseUrl: 'https://default.example/v1',
        registryBaseUrl: 'https://default.example/v1',
      },
    ];
    const options = buildAcpModelOptions(models);

    expect(options[0]?.modelId).not.toBe(options[1]?.modelId);
    expect(
      resolveAcpModelOption(options[0]!.modelId, models),
    ).not.toHaveProperty('baseUrl');
    expect(
      getCurrentAcpModelId(options, 'shared-model', AuthType.USE_OPENAI, null),
    ).toBe(options[0]?.modelId);
    expect(
      getCurrentAcpModelId(
        options,
        'shared-model',
        AuthType.USE_OPENAI,
        'https://default.example/v1',
      ),
    ).toBe(options[1]?.modelId);
    expect(
      getCurrentAcpModelId(
        options,
        'shared-model',
        AuthType.USE_OPENAI,
        'https://outside.example/v1',
      ),
    ).toBe('shared-model');
  });

  // 【補足】ここから 4 件は ID 文字列 `model(authType)` の解析。末尾の括弧だけを接尾部として扱い、
  // 括弧の中身が有効な AuthType でなければ分解せず全体をモデル ID とみなす。
  it('extracts base model id when string ends with parentheses', () => {
    expect(parseAcpBaseModelId(`qwen3(${AuthType.USE_OPENAI})`)).toBe('qwen3');
  });

  it('does not strip when parentheses are not a trailing suffix', () => {
    expect(parseAcpBaseModelId('qwen3(x) y')).toBe('qwen3(x) y');
  });

  it('parses modelId and validates authType', () => {
    expect(parseAcpModelOption(` qwen3(${AuthType.USE_OPENAI}) `)).toEqual({
      modelId: 'qwen3',
      authType: AuthType.USE_OPENAI,
    });
  });

  it('returns trimmed input as modelId when authType is invalid', () => {
    expect(parseAcpModelOption('qwen3(not-a-real-auth)')).toEqual({
      modelId: 'qwen3(not-a-real-auth)',
    });
  });

  // 【補足】sanitizeProviderBaseUrl() がユーザー情報（user:password@）だけを取り除くことを多数の形で確認する。
  // - URL でない文字列や、パス中の `@`（例: /v1/@scope）はそのまま
  // - 不正なポート番号（99999）で URL として解析できない場合も、自前の解析で `@` 以前を除去する
  // - パスワードに空白・引用符・%エンコード・`/` `?` `#` が含まれても確実に除去する
  // 【補足】ログやエラーメッセージに baseUrl を出すときに秘密情報を漏らさないための関数。
  it.each([
    ['not-a-url', 'not-a-url'],
    ['https://api.example/v1', 'https://api.example/v1'],
    ['https://api.example/v1/@scope', 'https://api.example/v1/@scope'],
    ['https://host:99999/path@domain', 'https://host:99999/path@domain'],
    ['https://user@api.example/v1', 'https://api.example/v1'],
    ['https://user@host:99999', 'https://host:99999'],
    ['https://user:secret@api.example/v1', 'https://api.example/v1'],
    [
      'https://user:secret@api.example/v1/@scope',
      'https://api.example/v1/@scope',
    ],
    ['https://user:p ass@api.example/v1', 'https://api.example/v1'],
    [`https://user:p'ass@api.example/v1`, 'https://api.example/v1'],
    ['https://user:p%2Fx@api.example/v1', 'https://api.example/v1'],
    ['https://user:p/x@api.example/v1', 'https://api.example/v1'],
    ['https://user:p?x@api.example/v1', 'https://api.example/v1'],
    ['https://user:p#x@api.example/v1', 'https://api.example/v1'],
    ['https://user:secret@api.example', 'https://api.example'],
  ])('sanitizes provider base URL credentials for %s', (input, expected) => {
    expect(sanitizeProviderBaseUrl(input)).toBe(expected);
  });

  // 【補足】publicProviderBaseUrl() は「公開してよい（設定ファイルにコミットしてよい）形」の URL を返す。
  // ユーザー情報・クエリ・フラグメントを捨て、安全と証明できない形なら undefined を返す。
  describe('publicProviderBaseUrl', () => {
    it.each([
      ['a clean endpoint byte-identically', 'https://api.example/v1'],
      ['userinfo stripped', 'https://user:sk-secret@api.example/v1'],
      ['query and hash dropped', 'https://api.example/v1?a=sk-secret#frag'],
    ])('publishes %s without the credential', (_label, input) => {
      expect(publicProviderBaseUrl(input) ?? '').not.toContain('sk-secret');
    });

    it.each([
      ['a plain slash', 'https://gw.example/v1/https://user:sk-secret@o.e/v1'],
      ['a semicolon', 'https://gw.example/v1;https://user:sk-secret@o.e/v1'],
      ['a brace', 'https://gw.example/v1{https://user:sk-secret@o.e/v1'],
    ])('refuses a second authority joined behind %s', (_label, input) => {
      // Clearing username/password/search/hash never touches `pathname`, so
      // all four read empty on these shapes while the credential is still in
      // the string `url.href` returns. A caller that reads a defined result as
      // "provably public" — `shareableAuxSelector`'s identity check at the
      // workspace-scope persist point — would then keep the suffix and write
      // the secret into the committable `.qwen/settings.json`. Enumerating
      // join characters does not converge: the slash case involves no folding
      // at all, and the brace case only differed by percent-encoding luck.
      //
      // 日本語
      // username、password、search、hash を消しても `pathname` は変わらない。
      // そのため、これら 4 項目がいずれも空でも、認証情報は
      // `url.href` が返す文字列に残る。戻り値が定義されているだけで
      // 公開できると判断する呼び出し元（ワークスペース設定の保存時に
      // `shareableAuxSelector` が行う同一性チェックなど）は、その接尾部を残し、
      // コミット可能な `.qwen/settings.json` に秘密情報を書き込んでしまう。
      // 区切り文字の列挙では問題を解決できない。スラッシュの場合は変換が
      // 一切不要で、波括弧の場合もたまたまパーセントエンコーディングの結果が違うだけ。
      expect(publicProviderBaseUrl(input)).toBeUndefined();
    });

    // 【補足】http/https 以外（スキーム無しの host:port、ftp、URL でない文字列）は undefined を返す。
    it.each(['localhost:11434', 'ftp://user:sk@host/v1', 'not a url'])(
      'refuses the non-http(s) shape %s',
      (input) => {
        expect(publicProviderBaseUrl(input)).toBeUndefined();
      },
    );
  });

  // 【補足】isInlineModelOverrideAllowed(): ターン単位のモデル上書き（modelOverride）を許可してよいかの判定。
  // 上書きは現在のエンドポイントと認証情報をそのまま使うため、同じ id でも別プロバイダーのモデルなら拒否する
  // （別アカウント/別エンドポイントへ誤って送信しないため）。
  describe('isInlineModelOverrideAllowed', () => {
    // 【補足】Config の実物は依存が多いため、テストに必要な 2 メソッドだけ持つオブジェクトを
    // `as unknown as Config` で Config 型に見せかけている（TS の型アサーション。実行時の変換はしない）。
    const makeConfig = (
      contentGeneratorConfig: unknown,
      available: unknown[],
    ): Config =>
      ({
        getContentGeneratorConfig: () => contentGeneratorConfig,
        getAvailableModelsForAuthType: () => available,
      }) as unknown as Config;

    it('allows a model that matches the active provider identity', () => {
      const config = makeConfig(
        {
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://provider-a.example/v1',
          apiKeyEnvKey: 'PROVIDER_A_KEY',
        },
        [
          {
            id: 'shared-id',
            authType: AuthType.USE_OPENAI,
            baseUrl: 'https://provider-a.example/v1',
            envKey: 'PROVIDER_A_KEY',
          },
        ],
      );
      expect(isInlineModelOverrideAllowed(config, 'shared-id')).toBe(true);
    });

    it('allows a model when both sides have no baseUrl/envKey (e.g. qwen-oauth)', () => {
      const config = makeConfig({ authType: AuthType.QWEN_OAUTH }, [
        { id: 'qwen-max', authType: AuthType.QWEN_OAUTH },
      ]);
      expect(isInlineModelOverrideAllowed(config, 'qwen-max')).toBe(true);
    });

    it('rejects a same-id model with a different baseUrl', () => {
      const config = makeConfig(
        {
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://provider-a.example/v1',
          apiKeyEnvKey: 'PROVIDER_A_KEY',
        },
        [
          {
            id: 'shared-id',
            authType: AuthType.USE_OPENAI,
            baseUrl: 'https://provider-b.example/v1',
            envKey: 'PROVIDER_A_KEY',
          },
        ],
      );
      expect(isInlineModelOverrideAllowed(config, 'shared-id')).toBe(false);
    });

    it('rejects a same-id model with a different credential env key', () => {
      const config = makeConfig(
        {
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://provider-a.example/v1',
          apiKeyEnvKey: 'PROVIDER_A_KEY',
        },
        [
          {
            id: 'shared-id',
            authType: AuthType.USE_OPENAI,
            baseUrl: 'https://provider-a.example/v1',
            envKey: 'PROVIDER_B_KEY',
          },
        ],
      );
      expect(isInlineModelOverrideAllowed(config, 'shared-id')).toBe(false);
    });

    it('rejects an unknown model id', () => {
      const config = makeConfig({ authType: AuthType.QWEN_OAUTH }, [
        { id: 'qwen-max', authType: AuthType.QWEN_OAUTH },
      ]);
      expect(isInlineModelOverrideAllowed(config, 'missing')).toBe(false);
    });

    // 【補足】fastOnly / voiceOnly / imageOnly のモデルは補助用途専用（メインの会話モデルには使えない）なので、
    // id が一致しても上書き先として認めない。
    it('does not match selector-only models', () => {
      const config = makeConfig({ authType: AuthType.QWEN_OAUTH }, [
        { id: 'qwen-fast', authType: AuthType.QWEN_OAUTH, fastOnly: true },
        { id: 'qwen-voice', authType: AuthType.QWEN_OAUTH, voiceOnly: true },
        { id: 'qwen-image', authType: AuthType.QWEN_OAUTH, imageOnly: true },
      ]);
      expect(isInlineModelOverrideAllowed(config, 'qwen-fast')).toBe(false);
      expect(isInlineModelOverrideAllowed(config, 'qwen-voice')).toBe(false);
      expect(isInlineModelOverrideAllowed(config, 'qwen-image')).toBe(false);
    });

    it('rejects when no active auth type is available', () => {
      const config = makeConfig(undefined, []);
      expect(isInlineModelOverrideAllowed(config, 'anything')).toBe(false);
    });
  });
});
