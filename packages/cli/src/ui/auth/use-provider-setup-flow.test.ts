/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

// 【補足】このファイルの役割: useProviderSetupFlow.ts の useProviderSetupFlow() フックの単体テスト。
// このフックは /auth の「プロバイダー（API キー方式）設定」ウィザードの状態機械で、
// プロトコル選択 → API 形式（wireApi: Chat Completions / Responses）選択 → baseUrl → API キー →
// モデル ID → 詳細設定 → 確認（review）画面、という手順を管理する。
// 呼び出し元は AuthDialog.tsx と opentui/dialogs-auth.tsx。
// 主な観点は「review 画面に表示するプレビュー JSON（previewJson）と、実際に submit で保存される
// インストール計画（core の buildInstallPlan() の結果）が一致すること」と「秘密情報（API キー・
// ヘッダー値）がプレビューに出ないこと」。
// renderHook は React フックをコンポーネント無しで実行するテスト用ヘルパー、act は状態更新を
// 確定（フラッシュ）させてから次に進むためのラッパー。上の `@vitest-environment jsdom` は
// このファイルだけブラウザ風の DOM 環境で動かす指定（React Testing Library に必要）。
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import {
  AuthType,
  buildInstallPlan,
  customProvider,
} from '@qwen-code/qwen-code-core';
import type { ProviderConfig } from '@qwen-code/qwen-code-core';
import { useProviderSetupFlow } from './useProviderSetupFlow.js';
import { maskApiKey } from './useAuth.js';

describe('useProviderSetupFlow API selection', () => {
  // A preset has no `protocolOptions`, so the API step never renders for it —
  // but the daemon/ACP contracts accept `wireApi` for any provider id, so a preset
  // can already hold a Responses install.
  //
  // 日本語
  // プリセット（組み込みのプロバイダー定義）には `protocolOptions` が無いので API 形式の選択ステップは
  // 表示されない。しかし daemon / ACP 側の契約ではどのプロバイダー ID にも `wireApi` を指定できるため、
  // プリセットでも既に Responses API でインストール済みということがあり得る。
  const preset: ProviderConfig = {
    id: 'deepseek',
    label: 'DeepSeek',
    description: 'DeepSeek',
    protocol: AuthType.USE_OPENAI,
    baseUrl: 'https://api.deepseek.com/v1',
    envKey: 'DEEPSEEK_API_KEY',
    models: [{ id: 'deepseek-v4' }],
    modelNamePrefix: 'DeepSeek',
  };

  // 【補足】カスタムプロバイダーで Responses API を選び、ウィザードを最後まで進めたとき、
  // review 画面のプレビュー JSON が submit に渡された入力から buildInstallPlan() で作る計画と
  // 一致すること（モデル定義・認証方式・モデル選択）を確認する。
  // さらに env の API キーはマスク表示（maskApiKey）で、生のキーはプレビュー文字列に含まれないこと。
  // reasoning.effort: 'medium' は Responses 用の既定値、contextWindowSize は詳細設定で入力した値。
  it('previews the same Responses model configuration that it submits', () => {
    const submit = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => useProviderSetupFlow(submit));
    act(() => result.current.start(customProvider));
    act(() => result.current.selectProtocol(AuthType.USE_OPENAI));
    expect(result.current.state.step).toBe('wireApi');
    act(() => result.current.selectWireApi('responses'));
    act(() => result.current.changeBaseUrl('https://gateway.example/v1'));
    act(() => result.current.submitBaseUrl());
    act(() => result.current.submitApiKey('sk-secret-test'));
    act(() => result.current.changeModelIds('model'));
    act(() => result.current.submitModelIds());
    act(() => result.current.toggleFocusedAdvancedOption());
    act(() => result.current.changeContextWindowSize('272000'));
    act(() => result.current.submitAdvancedConfig());
    const preview = JSON.parse(result.current.state.previewJson);
    act(() => result.current.submit());
    const [provider, inputs] = submit.mock.calls[0]!;
    const plan = buildInstallPlan(provider, inputs);
    expect(preview.modelProviders).toEqual({
      openai: plan.modelProviders![0]!.models,
    });
    expect(preview.modelProviders.openai[0]).toMatchObject({
      wireApi: 'responses',
      generationConfig: {
        reasoning: { effort: 'medium' },
        contextWindowSize: 272000,
      },
    });
    expect(preview.security.auth.selectedType).toBe(plan.authType);
    expect(preview.model).toEqual({ name: 'model', baseUrl: inputs.baseUrl });
    expect(Object.values(preview.env)).toEqual([maskApiKey(inputs.apiKey)]);
    expect(result.current.state.previewJson).not.toContain(inputs.apiKey);
  });

  // 【補足】既に保存済みのモデル定義（名前・コンテキスト長・サンプリング設定）がある状態で同じモデルを
  // 再設定した場合、プレビューと submit の両方で保存済みのメタデータが引き継がれることを確認する。
  // `!` は TypeScript の非 null アサーション（null/undefined でないとコンパイラに伝える。実行時チェックなし）。
  it('uses the saved canonical model metadata in both preview and submit', () => {
    const inputs = {
      protocol: AuthType.USE_OPENAI,
      wireApi: 'responses' as const,
      baseUrl: 'https://gateway.example/v1',
      apiKey: 'test-secret',
      modelIds: ['same'],
    };
    const models = buildInstallPlan(customProvider, inputs).modelProviders![0]!
      .models;
    models[0] = {
      ...models[0]!,
      name: 'Saved name',
      generationConfig: {
        contextWindowSize: 32000,
        samplingParams: { temperature: 0.25 },
      },
    };
    const submit = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() =>
      useProviderSetupFlow(submit, { openai: models }),
    );
    act(() => result.current.start(customProvider));
    act(() => result.current.selectProtocol(AuthType.USE_OPENAI));
    act(() => result.current.selectWireApi('responses'));
    act(() => result.current.changeBaseUrl(inputs.baseUrl));
    act(() => result.current.submitBaseUrl());
    act(() => result.current.submitApiKey(inputs.apiKey));
    act(() => result.current.changeModelIds('same'));
    act(() => result.current.submitModelIds());
    act(() => result.current.submitAdvancedConfig());
    const preview = JSON.parse(result.current.state.previewJson);
    act(() => result.current.submit());
    const [provider, submittedInputs] = submit.mock.calls[0]!;
    expect(preview.modelProviders.openai).toEqual(
      buildInstallPlan(provider, submittedInputs, models).modelProviders![0]!
        .models,
    );
    expect(preview.modelProviders.openai[0]).toMatchObject({
      name: 'Saved name',
      generationConfig: {
        contextWindowSize: 32000,
        samplingParams: { temperature: 0.25 },
      },
    });
    expect(result.current.state.previewJson).not.toContain(inputs.apiKey);
  });

  // Reconnect the custom provider on Chat Completions at `baseUrl` with the
  // given ids and stop on the review step, where the preview is computed.
  //
  // 日本語
  // カスタムプロバイダーを Chat Completions で、指定の `baseUrl` とモデル ID で再接続し、
  // プレビューが計算される review ステップで止めるヘルパー。
  // 【補足】Parameters<typeof useProviderSetupFlow>[1] は「この関数の 2 番目の引数の型」を取り出す
  // TypeScript のユーティリティ型。引数の型を重複定義せずに済む。
  const reviewCustomReconnect = (
    submit: ReturnType<typeof vi.fn>,
    modelProviders: Parameters<typeof useProviderSetupFlow>[1],
    baseUrl: string,
    modelIds: string,
    rawModelProviders?: Parameters<typeof useProviderSetupFlow>[4],
  ) => {
    const { result } = renderHook(() =>
      useProviderSetupFlow(
        submit,
        modelProviders,
        undefined,
        undefined,
        rawModelProviders,
      ),
    );
    act(() => result.current.start(customProvider));
    act(() => result.current.selectProtocol(AuthType.USE_OPENAI));
    act(() => result.current.selectWireApi('chat-completions'));
    act(() => result.current.changeBaseUrl(baseUrl));
    act(() => result.current.submitBaseUrl());
    act(() => result.current.submitApiKey('sk-secret-test'));
    act(() => result.current.changeModelIds(modelIds));
    act(() => result.current.submitModelIds());
    act(() => result.current.submitAdvancedConfig());
    expect(result.current.state.step).toBe('review');
    return result;
  };

  it('shows the credential refusal on review instead of throwing in render', () => {
    // Two saved models on one endpoint can carry different credential
    // references (an older 6-char generated key next to a 12-char one, or
    // distinct explicit envKeys). buildInstallPlan refuses to reconnect them
    // under a single key; the preview runs during render, so the refusal has
    // to be surfaced there rather than escape to the root error boundary.
    //
    // 日本語
    // 同じエンドポイントに保存された 2 つのモデルが、異なる認証情報の参照を持つことがある
    // （古い 6 文字の生成キーと 12 文字のキーが並ぶ場合や、明示的な envKey が別々の場合）。
    // buildInstallPlan はそれらを 1 つのキーでまとめて再接続することを拒否する。プレビューは
    // レンダー中に実行されるので、その拒否は例外としてルートのエラーバウンダリまで飛ばさず、
    // review 画面上に表示しなければならない。
    const baseUrl = 'https://gateway.example/v1';
    const saved = (keyA: string, keyB: string) => ({
      openai: [
        { id: 'a', baseUrl, envKey: keyA },
        { id: 'b', baseUrl, envKey: keyB },
      ],
    });
    const split = reviewCustomReconnect(
      vi.fn(),
      saved(
        'QWEN_CUSTOM_API_KEY_OPENAI_GATEWAY_ABC123',
        'QWEN_CUSTOM_API_KEY_OPENAI_GATEWAY_ABC123DEF456',
      ),
      baseUrl,
      'a, b',
    );
    expect(split.current.state.previewJson).toBe('');
    expect(split.current.state.previewError).toContain(
      'different credential references',
    );

    // Control: a shared credential reference previews normally.
    // 対照実験: 認証情報の参照が共通ならプレビューは普通に表示される。
    const shared = reviewCustomReconnect(
      vi.fn(),
      saved(
        'QWEN_CUSTOM_API_KEY_OPENAI_GATEWAY_ABC123',
        'QWEN_CUSTOM_API_KEY_OPENAI_GATEWAY_ABC123',
      ),
      baseUrl,
      'a, b',
    );
    expect(shared.current.state.previewError).toBe('');
    expect(
      JSON.parse(shared.current.state.previewJson).modelProviders.openai,
    ).toHaveLength(2);
  });

  it('masks preserved custom header values in the preview but not the plan', () => {
    // Merged settings are env-resolved, so a saved `${TOKEN}` header reaches
    // the hook as the real secret. The review screen masks the API key; it
    // must not print that header value next to it.
    //
    // 日本語
    // マージ済み設定は環境変数が展開済みなので、保存された `${TOKEN}` ヘッダーは本物の秘密値として
    // フックに届く。review 画面は API キーをマスクしているのだから、その横にこのヘッダー値を
    // 表示してはいけない。
    // 【補足】一方で submit 後の計画（実際に使う設定）には本物の値が残っている必要があるので、
    // 後半でそれも確認している。
    const baseUrl = 'https://gateway.example/v1';
    const models = [
      {
        id: 'gpt-5',
        baseUrl,
        envKey: 'K',
        generationConfig: {
          customHeaders: { Authorization: 'Bearer sk-live-secret' },
        },
      },
    ];
    const submit = vi.fn().mockResolvedValue(undefined);
    const result = reviewCustomReconnect(
      submit,
      { openai: models },
      baseUrl,
      'gpt-5',
    );
    const previewJson = result.current.state.previewJson;
    expect(previewJson).toContain('Authorization');
    expect(previewJson).not.toContain('sk-live-secret');
    expect(
      JSON.parse(previewJson).modelProviders.openai[0].generationConfig,
    ).toEqual({ customHeaders: { Authorization: '***' } });

    act(() => result.current.submit());
    const [provider, inputs] = submit.mock.calls[0]!;
    const plan = buildInstallPlan(provider, inputs, models);
    expect(plan.modelProviders![0]!.models[0]!.generationConfig).toEqual({
      customHeaders: { Authorization: 'Bearer sk-live-secret' },
    });
  });

  it('renders preserved `${VAR}` references as written instead of the resolved secret', () => {
    // Loading resolves every string in the tree, so a reference saved in any
    // preserved field — not only `customHeaders` — reaches the hook as the
    // live value, while the writer restores the placeholder before persisting.
    // The review screen claims to show what will be saved, so it renders the
    // same placeholder form; a literal header value stays masked.
    //
    // 日本語
    // 設定の読み込みではツリー内のすべての文字列が展開されるため、`customHeaders` に限らず
    // 保持されるあらゆるフィールドの参照が実値としてフックに届く。一方、書き込み側は保存前に
    // プレースホルダーへ戻す。review 画面は「これから保存される内容」を見せる画面なので、
    // 同じプレースホルダー形式で表示する。リテラル（参照でない）ヘッダー値はマスクのまま。
    // 【補足】raw = ファイルに書かれたままの値（${VAR} 付き）、resolved = 環境変数展開後の値。
    // フックの第 5 引数 rawModelProviders に raw を渡すことで、表示用には raw を使えるようにしている。
    const baseUrl = 'https://gateway.example/v1';
    const raw = [
      {
        id: 'gpt-5',
        baseUrl,
        envKey: 'K',
        generationConfig: {
          customHeaders: {
            Authorization: 'Bearer ${GATEWAY_TOKEN}',
            'X-Static': 'literal-token',
          },
          extra_body: { api_key: '${GATEWAY_KEY}' },
        },
      },
    ];
    const resolved = [
      {
        ...raw[0]!,
        generationConfig: {
          customHeaders: {
            Authorization: 'Bearer sk-live-token',
            'X-Static': 'literal-token',
          },
          extra_body: { api_key: 'sk-live-extra-body' },
        },
      },
    ];
    const submit = vi.fn().mockResolvedValue(undefined);
    const result = reviewCustomReconnect(
      submit,
      { openai: resolved },
      baseUrl,
      'gpt-5',
      { openai: raw },
    );
    expect(result.current.state.previewError).toBe('');
    const previewJson = result.current.state.previewJson;
    expect(previewJson).not.toContain('sk-live-token');
    expect(previewJson).not.toContain('sk-live-extra-body');
    expect(
      JSON.parse(previewJson).modelProviders.openai[0].generationConfig,
    ).toMatchObject({
      customHeaders: {
        Authorization: 'Bearer ${GATEWAY_TOKEN}',
        'X-Static': '***',
      },
      extra_body: { api_key: '${GATEWAY_KEY}' },
    });

    // The plan still carries the resolved values the runtime needs.
    // 計画（plan）には、ランタイムが必要とする展開済みの値が引き続き入っている。
    act(() => result.current.submit());
    const [provider, inputs] = submit.mock.calls[0]!;
    const plan = buildInstallPlan(provider, inputs, resolved);
    expect(plan.modelProviders![0]!.models[0]!.generationConfig).toMatchObject(
      resolved[0]!.generationConfig,
    );
  });

  // 【補足】保存済みの認証方式が USE_OPENAI_RESPONSES なら、プロトコル OpenAI ＋ wireApi 'responses' を
  // 初期値として埋める。その後 Anthropic に切り替えると API 形式の選択は無関係になるので、
  // submit の入力から wireApi が消えていることを確認する。
  it('prefills saved Responses and clears API when switching to Anthropic', () => {
    const submit = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => useProviderSetupFlow(submit));
    act(() =>
      result.current.start(customProvider, AuthType.USE_OPENAI_RESPONSES),
    );
    expect(result.current.state.protocol).toBe(AuthType.USE_OPENAI);
    expect(result.current.state.wireApi).toBe('responses');
    act(() => result.current.selectProtocol(AuthType.USE_OPENAI));
    expect(result.current.state.wireApi).toBe('responses');
    act(() => result.current.goBack());
    act(() => result.current.selectProtocol(AuthType.USE_ANTHROPIC));
    expect(result.current.state.step).toBe('baseUrl');
    act(() => result.current.submit());
    expect(submit.mock.calls[0]![1]).not.toHaveProperty('wireApi');
  });

  // 【補足】プリセット（DeepSeek）が Responses API で保存済みの状態で再認証するケース。
  // mixed=true ではモデルの一部だけが Responses。いずれの場合も、ユーザーが選んでいない
  // （画面に出ていない）wireApi を入力として送らず（broadcast しない）、保存済みのモデル定義を
  // そのまま保持すること、プレビューと計画が一致することを確認する。
  it.each([false, true])(
    'preserves saved preset APIs without broadcasting a hidden choice (mixed: %s)',
    (mixed) => {
      const config = {
        ...preset,
        models: mixed
          ? [{ id: 'deepseek-v4' }, { id: 'deepseek-pro' }]
          : preset.models,
        showAdvancedConfig: true,
      };
      const models = [
        {
          id: 'deepseek-v4',
          name: '[DeepSeek] Tuned',
          envKey: 'DEEPSEEK_API_KEY',
          baseUrl: 'https://api.deepseek.com/v1',
          wireApi: 'responses' as const,
        },
        ...(mixed
          ? [
              {
                id: 'deepseek-pro',
                name: '[DeepSeek] Pro',
                envKey: 'DEEPSEEK_API_KEY',
                baseUrl: 'https://api.deepseek.com/v1',
              },
            ]
          : []),
      ];
      const selection = {
        id: 'deepseek-v4',
        authType: AuthType.USE_OPENAI_RESPONSES,
      };
      const submit = vi.fn().mockResolvedValue(undefined);
      const { result } = renderHook(() =>
        useProviderSetupFlow(submit, { openai: models }, undefined, selection),
      );
      act(() => result.current.start(config, AuthType.USE_OPENAI_RESPONSES));
      expect(result.current.state.step).toBe('apiKey');
      act(() => result.current.submitApiKey('sk-secret-test'));
      act(() => result.current.submitAdvancedConfig());
      const preview = JSON.parse(result.current.state.previewJson);
      act(() => result.current.submit());
      expect(submit).toHaveBeenCalledOnce();
      const [provider, inputs] = submit.mock.calls[0]!;
      expect(inputs).not.toHaveProperty('wireApi');
      const plan = buildInstallPlan(provider, inputs, models, selection);
      expect(plan.modelProviders![0]!.models).toEqual(models);
      expect(preview.modelProviders.openai).toEqual(models);
      expect(preview.security.auth.selectedType).toBe(plan.authType);
      expect(plan.authType).toBe(AuthType.USE_OPENAI_RESPONSES);
      expect(preview.model.name).toBe(plan.modelSelection!.modelId);
      expect(result.current.state.previewJson).not.toContain(inputs.apiKey);
    },
  );

  it('omits api when re-authenticating a preset with no Responses install', () => {
    // A preset re-authentication that carries no Responses install must submit
    // without `wireApi`: stamping the default route would make the recorded
    // model-list version irreproducible by buildProviderTemplate and prompt a
    // spurious update on every launch.
    //
    // 日本語
    // Responses のインストールを持たないプリセットを再認証するときは `wireApi` 無しで submit しなければならない。
    // 既定の経路を書き込んでしまうと、記録されたモデル一覧のバージョンが buildProviderTemplate で
    // 再現できなくなり、起動のたびに不要な「更新があります」の案内が出てしまう。
    // 【補足】プリセットで API キー入力だけで完了（submitApiKey で即 submit）する流れも確認している。
    const submit = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => useProviderSetupFlow(submit));
    act(() => result.current.start(preset));
    act(() => result.current.submitApiKey('sk-secret-test'));
    expect(submit).toHaveBeenCalledOnce();
    expect(submit.mock.calls[0]![1]).not.toHaveProperty('wireApi');
  });

  // 【補足】baseUrl 入力欄のプレースホルダー（既定値の表示）が、選択中の API 形式に応じて変わることを確認する。
  // Responses は 'https://api.openai.com'、Chat Completions は 'https://api.openai.com/v1'。
  // 空のまま submit するとプレースホルダーの値が baseUrl として採用される。
  it('derives the baseUrl placeholder from the effective API route', () => {
    const submit = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => useProviderSetupFlow(submit));
    act(() =>
      result.current.start(customProvider, AuthType.USE_OPENAI_RESPONSES),
    );
    act(() => result.current.selectProtocol(AuthType.USE_OPENAI));
    // The Responses API prefilled from the saved model keeps the protocol
    // reselection on the Responses wire's default endpoint.
    //
    // 日本語
    // 保存済みモデルから事前入力された Responses API により、プロトコルを選び直しても
    // Responses 用の既定エンドポイントのままになる。
    expect(result.current.state.baseUrlPlaceholder).toBe(
      'https://api.openai.com',
    );
    act(() => result.current.selectWireApi('chat-completions'));
    expect(result.current.state.baseUrlPlaceholder).toBe(
      'https://api.openai.com/v1',
    );
    act(() => result.current.goBack());
    act(() => result.current.selectWireApi('responses'));
    expect(result.current.state.baseUrlPlaceholder).toBe(
      'https://api.openai.com',
    );
    act(() => result.current.submitBaseUrl());
    expect(result.current.state.baseUrl).toBe('https://api.openai.com');
    // Switching routes after a blank submit must drop the endpoint auto-filled
    // from the previous route's placeholder — otherwise the install persists
    // the Responses default onto the Chat Completions wire, where the SDK
    // appends no /v1 and every request 404s.
    //
    // 日本語
    // 空欄で submit した後に経路（API 形式）を切り替えたら、前の経路のプレースホルダーから
    // 自動入力されたエンドポイントは破棄しなければならない。そうしないと Responses の既定値が
    // Chat Completions 側に保存され、SDK が /v1 を付け足さないため全リクエストが 404 になる。
    act(() => result.current.goBack());
    act(() => result.current.goBack());
    act(() => result.current.selectWireApi('chat-completions'));
    expect(result.current.state.baseUrl).toBe('https://api.openai.com/v1');
    expect(result.current.state.baseUrlPlaceholder).toBe(
      'https://api.openai.com/v1',
    );
    act(() => result.current.submitBaseUrl());
    expect(result.current.state.baseUrl).toBe('https://api.openai.com/v1');
  });
  // 【補足】ユーザーが自分で入力したエンドポイントは、API 形式を切り替えても上書きされずに残ることを確認する
  // （上のテストで破棄されるのは「プレースホルダーから自動入力された値」だけ）。
  it.each(['responses', 'chat-completions'] as const)(
    'keeps a typed endpoint when selecting %s',
    (wireApi) => {
      const { result } = renderHook(() => useProviderSetupFlow(vi.fn()));
      act(() => result.current.start(customProvider));
      act(() => result.current.selectProtocol(AuthType.USE_OPENAI));
      act(() => result.current.selectWireApi('chat-completions'));
      act(() =>
        result.current.changeBaseUrl('https://private-gateway.example/v1'),
      );
      act(() => result.current.goBack());
      act(() => result.current.selectWireApi(wireApi));
      expect(result.current.state.baseUrl).toBe(
        'https://private-gateway.example/v1',
      );
    },
  );
});
