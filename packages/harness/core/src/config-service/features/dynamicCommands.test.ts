/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: dynamic_commands 機能ゲート（./dynamicCommands.ts）のテスト。
// 動的コマンドとは、リモート設定から期間限定で配信されるスラッシュコマンド（例: キャンペーン用の /invite）のこと。
// 設定値の JSON を parseDynamicCommandsValue() で解析し、名前・本文（プロンプト）・外部 API のエンドポイント（detail / interaction）・
// 表示テンプレート（display）・公開期間（startTime〜endTime）などを camelCase に正規化する。
// 不正なコマンドは個別に除外し、期間外のものは表示しない。値を受け取ると coreEvents の変更イベントを発火し、
// CLI 側（packages/harness/cli/src/ui/hooks/slashCommandProcessor.ts）がコマンド一覧を再読み込みする。
import { beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】設定サービス（../index.js）をモック化。vi.mock() はファイル先頭へ巻き上げられるので、
// 下の import より後ろに書かれていても、import される時点で既にモックが効いている。
const mocks = vi.hoisted(() => ({
  getConfigValue: vi.fn(),
  subscribeConfigValue: vi.fn(),
}));

vi.mock('../index.js', () => ({
  getConfigValue: mocks.getConfigValue,
  subscribeConfigValue: mocks.subscribeConfigValue,
}));
import { coreEvents } from '../../utils/events.js';
import {
  getDynamicCommandDefinitions,
  parseDynamicCommandsValue,
  registerDynamicCommandsFeature,
  DYNAMIC_COMMANDS_GATE,
  resetDynamicCommandsForTesting,
} from './dynamicCommands.js';

// 【補足】ログ出力とイベント発火（coreEvents.emitDynamicCommandsChanged）もモック化し、イベントが発火されたかを検証できるようにする。
vi.mock('../../utils/runLogger.js', () => ({
  runLogger: {
    log: vi.fn(),
    warn: vi.fn(),
  },
}));

vi.mock('../../utils/events.js', () => ({
  coreEvents: {
    emitDynamicCommandsChanged: vi.fn(),
  },
}));

// 【補足】NOW_MS: 公開期間判定のテストで使う基準時刻。ACTIVE_WINDOW: 2000〜2999 年という「常に期間内」の公開期間で、
// 期間判定以外を検証するテストでコマンドが除外されないようにするための共通値。
const NOW_MS = Date.parse('2026-07-10T00:00:00Z');
const ACTIVE_WINDOW = {
  startTime: '2000-01-01T00:00:00Z',
  endTime: '2999-12-31T23:59:59Z',
};

describe('config-service/features/dynamicCommands', () => {
  let valueListener: ((value: unknown) => void) | undefined;

  // 【補足】各テストの前にモジュール内のキャッシュ（最後に受け取ったコマンド定義）をリセットし、
  // 購読関数のモックで登録コールバックを valueListener に保存する（後でテストから直接呼んで設定変更を再現する）。
  beforeEach(() => {
    resetDynamicCommandsForTesting();
    mocks.getConfigValue.mockReset();
    mocks.subscribeConfigValue.mockReset();
    valueListener = undefined;
    mocks.subscribeConfigValue.mockImplementation((_key, listener) => {
      valueListener = listener;
      return () => {};
    });
    vi.mocked(coreEvents.emitDynamicCommandsChanged).mockClear();
  });

  // 【補足】登録時に 'dynamic_commands' キーを購読することを確認する。
  it('registers the dynamic_commands feature gate', () => {
    registerDynamicCommandsFeature();

    expect(mocks.subscribeConfigValue).toHaveBeenCalledWith(
      DYNAMIC_COMMANDS_GATE,
      expect.any(Function),
    );
  });

  // 【補足】設定値が無ければコマンドは 0 件。
  it('uses an empty command list when the gate is missing', () => {
    expect(getDynamicCommandDefinitions()).toEqual([]);
  });

  // 【補足】false や 'true' のような真偽値だけの値はコマンド定義を含まないので、0 件として扱う。
  it('treats boolean feature gate values as no dynamic commands', () => {
    expect(parseDynamicCommandsValue(false)).toEqual({ commands: [] });
    expect(parseDynamicCommandsValue('true')).toEqual({ commands: [] });
  });

  // 【補足】単一の command オブジェクトの解析。正規化のポイント:
  // - name の先頭の '/' を取り除く（'/review' → 'review'）
  // - prompt は content に、allowed_tools（snake_case）は allowedTools に変換
  // - 文字列の 'false' / 'true' は boolean に変換（hidden / autoExecute）
  it('parses a single command object', () => {
    const parsed = parseDynamicCommandsValue({
      command: {
        name: '/review',
        prompt: 'Review $ARGUMENTS',
        description: 'Review current changes',
        ...ACTIVE_WINDOW,
        altNames: ['cr'],
        argumentHint: '<scope>',
        argNames: ['scope'],
        allowed_tools: ['Read', 'Grep'],
        model: 'qwen-model',
        effort: 'high',
        whenToUse: 'Use for code review',
        hidden: 'false',
        autoExecute: 'true',
      },
    });

    expect(parsed?.commands).toEqual([
      {
        name: 'review',
        content: 'Review $ARGUMENTS',
        description: 'Review current changes',
        ...ACTIVE_WINDOW,
        altNames: ['cr'],
        argumentHint: '<scope>',
        argNames: ['scope'],
        allowedTools: ['Read', 'Grep'],
        model: 'qwen-model',
        effort: 'high',
        whenToUse: 'Use for code review',
        hidden: false,
        autoExecute: true,
      },
    ]);
  });

  // 【補足】detail（コマンド実行前に情報を取得するエンドポイントの配列）と interaction（ユーザー入力を送るエンドポイント）、
  // ローディング表示やエラーメッセージの設定がそのまま保持されることを確認する。
  // $ARGUMENTS はコマンド引数で置き換えられるプレースホルダー。
  it('parses detail and interaction endpoint configs', () => {
    const parsed = parseDynamicCommandsValue({
      commands: [
        {
          name: 'ask-docs',
          description: 'Ask docs service',
          loadingMessage: 'Loading docs...',
          errorMessages: {
            detail: 'Failed to load docs.',
            interaction: 'Failed to ask docs.',
          },
          ...ACTIVE_WINDOW,
          detail: [
            {
              domain: 'api.example.test',
              path: '/commands/detail',
              method: 'GET',
              params: { id: 'ask-docs' },
            },
          ],
          interaction: {
            domain: 'https://chat.example.test',
            path: '/commands/interact',
            method: 'POST',
            params: { query: '$ARGUMENTS' },
            headers: { 'x-source': 'qwen' },
          },
        },
      ],
    });

    expect(parsed?.commands).toEqual([
      {
        name: 'ask-docs',
        description: 'Ask docs service',
        loadingMessage: 'Loading docs...',
        errorMessages: {
          detail: 'Failed to load docs.',
          interaction: 'Failed to ask docs.',
        },
        ...ACTIVE_WINDOW,
        detail: [
          {
            domain: 'api.example.test',
            path: '/commands/detail',
            method: 'GET',
            params: { id: 'ask-docs' },
          },
        ],
        interaction: {
          domain: 'https://chat.example.test',
          path: '/commands/interact',
          method: 'POST',
          params: { query: '$ARGUMENTS' },
          headers: { 'x-source': 'qwen' },
        },
      },
    ]);
  });

  // 【補足】受け取り資格の設定（ineligibleMessage: 資格が無いときの表示、requiresCanClaim: 受け取り可能かの事前確認を要するか）を
  // camelCase / snake_case のどちらでも読めること、'true' 文字列が boolean に変換されることを確認する。
  // description を省略すると 'Dynamic command <名前>' が自動で補われる。
  it('parses camelCase and snake_case eligibility options', () => {
    const parsed = parseDynamicCommandsValue({
      commands: [
        {
          name: 'claim-camel',
          content: 'Claim camel',
          ineligibleMessage: 'This account is not eligible.',
          requiresCanClaim: true,
          ...ACTIVE_WINDOW,
        },
        {
          name: 'claim-snake',
          content: 'Claim snake',
          ineligible_message: 'This activity is unavailable.',
          requires_can_claim: 'true',
          ...ACTIVE_WINDOW,
        },
      ],
    });

    expect(parsed?.commands).toEqual([
      {
        name: 'claim-camel',
        content: 'Claim camel',
        description: 'Dynamic command claim-camel',
        ineligibleMessage: 'This account is not eligible.',
        requiresCanClaim: true,
        ...ACTIVE_WINDOW,
      },
      {
        name: 'claim-snake',
        content: 'Claim snake',
        description: 'Dynamic command claim-snake',
        ineligibleMessage: 'This activity is unavailable.',
        requiresCanClaim: true,
        ...ACTIVE_WINDOW,
      },
    ]);
  });

  // 【補足】実行前の確認プロンプト（confirmationPrompt / confirmation_prompt）を両表記で読めることを確認する。
  it('parses camelCase and snake_case confirmation prompts', () => {
    const parsed = parseDynamicCommandsValue({
      commands: [
        {
          name: 'confirm-camel',
          content: 'Run camel action',
          confirmationPrompt: 'Run the camel action?',
          ...ACTIVE_WINDOW,
        },
        {
          name: 'confirm-snake',
          content: 'Run snake action',
          confirmation_prompt: 'Run the snake action?',
          ...ACTIVE_WINDOW,
        },
      ],
    });

    expect(parsed?.commands).toEqual([
      {
        name: 'confirm-camel',
        content: 'Run camel action',
        description: 'Dynamic command confirm-camel',
        confirmationPrompt: 'Run the camel action?',
        ...ACTIVE_WINDOW,
      },
      {
        name: 'confirm-snake',
        content: 'Run snake action',
        description: 'Dynamic command confirm-snake',
        confirmationPrompt: 'Run the snake action?',
        ...ACTIVE_WINDOW,
      },
    ]);
  });

  // 【補足】display（コマンド結果の表示テンプレート）の解析。required_fields は detail の応答に必須のフィールド名で、
  // lines 内の ${CLI_DETAIL.code} は detail の応答値で置き換えられるプレースホルダー
  // （テストコード上は普通の文字列リテラルなので JavaScript のテンプレート展開はされない）。
  it('parses a configured display with required detail fields', () => {
    const parsed = parseDynamicCommandsValue({
      commands: [
        {
          name: 'invite',
          ...ACTIVE_WINDOW,
          detail: [
            {
              domain: 'OpenAPI',
              path: '/sash/api/v1/me/invitationCode',
            },
          ],
          display: {
            required_fields: ['code'],
            lines: [
              '/invite to get 400 credits when a friend signs up',
              'Your invite link',
              'https://example.com/invite?code=${CLI_DETAIL.code}',
            ],
          },
        },
      ],
    });

    expect(parsed?.commands[0].display).toEqual({
      requiredFields: ['code'],
      lines: [
        '/invite to get 400 credits when a friend signs up',
        'Your invite link',
        'https://example.com/invite?code=${CLI_DETAIL.code}',
      ],
    });
  });

  // 【補足】lines が空の display は不正とみなし、そのコマンド自体を除外することを確認する。
  it('rejects an invalid configured display', () => {
    const parsed = parseDynamicCommandsValue({
      commands: [
        {
          name: 'invalid-display',
          ...ACTIVE_WINDOW,
          detail: [
            {
              domain: 'OpenAPI',
              path: '/commands/detail',
            },
          ],
          display: { lines: [] },
        },
      ],
    });

    expect(parsed).toEqual({ commands: [] });
  });

  // 【補足】requiresCanClaim が boolean として解釈できない値（'yes' や 2）のコマンドは除外され、正しい値のものだけ残ることを確認する。
  it('rejects invalid requiresCanClaim values', () => {
    const parsed = parseDynamicCommandsValue({
      commands: [
        {
          name: 'valid-guard',
          content: 'Valid guard',
          requiresCanClaim: true,
          ...ACTIVE_WINDOW,
        },
        {
          name: 'invalid-string-guard',
          content: 'Invalid string guard',
          requiresCanClaim: 'yes',
          ...ACTIVE_WINDOW,
        },
        {
          name: 'invalid-number-guard',
          content: 'Invalid number guard',
          requires_can_claim: 2,
          ...ACTIVE_WINDOW,
        },
      ],
    });

    expect(parsed?.commands.map((command) => command.name)).toEqual([
      'valid-guard',
    ]);
  });

  // 【補足】detail は配列でなければならず、旧形式の単一オブジェクトは受け付けない（コマンドごと除外）ことを確認する。
  it('rejects a single detail endpoint object', () => {
    const parsed = parseDynamicCommandsValue({
      commands: [
        {
          name: 'legacy-detail',
          ...ACTIVE_WINDOW,
          detail: {
            domain: 'api.example.test',
            path: '/commands/detail',
          },
          interaction: {
            domain: 'api.example.test',
            path: '/commands/interact',
          },
        },
      ],
    });

    expect(parsed).toEqual({ commands: [] });
  });

  // 【補足】複数の detail エンドポイントが順序どおり保持され、それぞれの認証方式（auth: 'bearer' / 'wasm'）やヘッダーも残ることを確認する。
  it('parses multiple detail endpoint configs in order', () => {
    const parsed = parseDynamicCommandsValue({
      commands: [
        {
          name: 'claim-ultimate',
          description: 'Claim 200 Ultimate uses',
          ...ACTIVE_WINDOW,
          detail: [
            {
              domain: 'https://test-openapi.example.com',
              path: '/api/v2/activity/claim/eligibility',
              auth: 'bearer',
            },
            {
              domain: 'https://test-api2.example.com',
              path: '/algo/api/v2/activity',
              auth: 'wasm',
              headers: { 'Accept-Language': 'en-US' },
            },
          ],
        },
      ],
    });

    expect(parsed?.commands[0].detail).toEqual([
      {
        domain: 'https://test-openapi.example.com',
        path: '/api/v2/activity/claim/eligibility',
        auth: 'bearer',
      },
      {
        domain: 'https://test-api2.example.com',
        path: '/algo/api/v2/activity',
        auth: 'wasm',
        headers: { 'Accept-Language': 'en-US' },
      },
    ]);
  });

  // 【補足】JSON 文字列の値も解析でき、enabled:false のコマンドや、本文・公開期間・名前が欠けた不正なエントリは除外されることを確認する。
  it('parses JSON commands and filters disabled or invalid entries', () => {
    const parsed = parseDynamicCommandsValue(
      JSON.stringify({
        commands: [
          { name: 'ship', content: 'Ship it', ...ACTIVE_WINDOW },
          {
            name: 'off',
            content: 'Disabled',
            enabled: false,
            ...ACTIVE_WINDOW,
          },
          { name: 'bad' },
          { content: 'Missing name' },
        ],
      }),
    );

    expect(parsed?.commands).toEqual([
      {
        name: 'ship',
        content: 'Ship it',
        description: 'Dynamic command ship',
        ...ACTIVE_WINDOW,
      },
    ]);
  });

  // 【補足】commands 配列形式の基本ケース。
  it('parses the commands array', () => {
    const parsed = parseDynamicCommandsValue({
      commands: [
        { name: 'dynamic', content: 'Run dynamic command', ...ACTIVE_WINDOW },
      ],
    });

    expect(parsed?.commands).toEqual([
      {
        name: 'dynamic',
        content: 'Run dynamic command',
        description: 'Dynamic command dynamic',
        ...ACTIVE_WINDOW,
      },
    ]);
  });

  // 【補足】トップレベルに name と command（文字列＝本文）を直接書いた簡略形式も 1 件のコマンドとして読めることを確認する。
  it('supports a top-level command string with a name', () => {
    const parsed = parseDynamicCommandsValue({
      name: 'hello',
      command: 'Say hello to $ARGUMENTS',
      ...ACTIVE_WINDOW,
    });

    expect(parsed?.commands).toEqual([
      {
        name: 'hello',
        content: 'Say hello to $ARGUMENTS',
        description: 'Dynamic command hello',
        ...ACTIVE_WINDOW,
      },
    ]);
  });

  // 【補足】第 2 引数で基準時刻（NOW_MS = 2026-07-10）を渡し、未開始（future）・期限切れ（expired）は除外、
  // 期間内（active）だけが残ることを確認する。
  it('filters commands outside the configured time window', () => {
    const parsed = parseDynamicCommandsValue(
      {
        commands: [
          {
            name: 'future',
            content: 'Not started',
            startTime: '2026-07-11T00:00:00Z',
            endTime: '2026-07-12T00:00:00Z',
          },
          {
            name: 'expired',
            content: 'Expired',
            startTime: '2026-07-08T00:00:00Z',
            endTime: '2026-07-09T00:00:00Z',
          },
          {
            name: 'active',
            content: 'Active',
            startTime: '2026-07-09T00:00:00Z',
            endTime: '2026-07-11T00:00:00Z',
          },
        ],
      },
      NOW_MS,
    );

    expect(parsed?.commands).toEqual([
      {
        name: 'active',
        content: 'Active',
        description: 'Dynamic command active',
        startTime: '2026-07-09T00:00:00Z',
        endTime: '2026-07-11T00:00:00Z',
      },
    ]);
  });

  // 【補足】開始・終了時刻が欠けている、日付として解釈できない、開始 > 終了 のコマンドはすべて除外されることを確認する。
  it('requires a valid start and end time for each command', () => {
    const parsed = parseDynamicCommandsValue(
      {
        commands: [
          { name: 'missing-start', content: 'No start', endTime: ACTIVE_WINDOW.endTime },
          {
            name: 'missing-end',
            content: 'No end',
            startTime: ACTIVE_WINDOW.startTime,
          },
          {
            name: 'invalid-start',
            content: 'Bad start',
            startTime: 'not-a-date',
            endTime: ACTIVE_WINDOW.endTime,
          },
          {
            name: 'invalid-range',
            content: 'Bad range',
            startTime: '2026-07-11T00:00:00Z',
            endTime: '2026-07-10T00:00:00Z',
          },
        ],
      },
      NOW_MS,
    );

    expect(parsed).toEqual({ commands: [] });
  });

  // 【補足】公開期間は start_time/end_time（snake_case）や startAt/endAt（別名）でも指定でき、startTime/endTime に正規化されることを確認する。
  it('accepts snake_case and startAt/endAt time window aliases', () => {
    const parsed = parseDynamicCommandsValue(
      {
        commands: [
          {
            name: 'snake',
            content: 'Snake',
            start_time: '2026-07-09T00:00:00Z',
            end_time: '2026-07-11T00:00:00Z',
          },
          {
            name: 'at-alias',
            content: 'Alias',
            startAt: '2026-07-09T00:00:00Z',
            endAt: '2026-07-11T00:00:00Z',
          },
        ],
      },
      NOW_MS,
    );

    expect(parsed?.commands).toEqual([
      {
        name: 'snake',
        content: 'Snake',
        description: 'Dynamic command snake',
        startTime: '2026-07-09T00:00:00Z',
        endTime: '2026-07-11T00:00:00Z',
      },
      {
        name: 'at-alias',
        content: 'Alias',
        description: 'Dynamic command at-alias',
        startTime: '2026-07-09T00:00:00Z',
        endTime: '2026-07-11T00:00:00Z',
      },
    ]);
  });

  // 【補足】購読コールバック経由で値が届くと、現在のコマンド一覧が更新され、再読み込みイベントが 1 回発火することを確認する。
  it('updates current state from onChange and emits a reload event', () => {
    registerDynamicCommandsFeature();
    valueListener?.({
      command: {
        name: 'dynamic',
        content: 'Run dynamic command',
        ...ACTIVE_WINDOW,
      },
    });

    expect(getDynamicCommandDefinitions()).toEqual([
      {
        name: 'dynamic',
        content: 'Run dynamic command',
        description: 'Dynamic command dynamic',
        ...ACTIVE_WINDOW,
      },
    ]);
    expect(coreEvents.emitDynamicCommandsChanged).toHaveBeenCalledTimes(1);
  });

  // 【補足】vi.useFakeTimers() / vi.setSystemTime() で現在時刻を偽装し、キャッシュ済みのコマンドでも取得のたびに
  // 「その時点で」公開期間内かを判定し直すことを確認する（開始前 → 期間内 → 終了後）。
  // finally で必ず本物のタイマーに戻し、他のテストに影響しないようにしている。
  it('rechecks cached commands against the current time window', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-07-10T00:00:00Z'));
      registerDynamicCommandsFeature();
      valueListener?.({
        commands: [
          {
            name: 'scheduled',
            content: 'Scheduled command',
            startTime: '2026-07-11T00:00:00Z',
            endTime: '2026-07-12T00:00:00Z',
          },
        ],
      });

      expect(getDynamicCommandDefinitions()).toEqual([]);

      vi.setSystemTime(new Date('2026-07-11T12:00:00Z'));
      expect(getDynamicCommandDefinitions()).toEqual([
        {
          name: 'scheduled',
          content: 'Scheduled command',
          description: 'Dynamic command scheduled',
          startTime: '2026-07-11T00:00:00Z',
          endTime: '2026-07-12T00:00:00Z',
        },
      ]);

      vi.setSystemTime(new Date('2026-07-13T00:00:00Z'));
      expect(getDynamicCommandDefinitions()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】購読で有効な値を受け取った後、getConfigValue() が不正な値（'not-json'）を返しても、
  // 直前の有効なコマンド一覧（last known-good）を返し続けることを確認する。
  it('keeps the last valid value when a fresh gate value is invalid', () => {
    registerDynamicCommandsFeature();
    valueListener?.({
      command: {
        name: 'dynamic',
        content: 'Run dynamic command',
        ...ACTIVE_WINDOW,
      },
    });

    mocks.getConfigValue.mockReturnValue('not-json');

    expect(getDynamicCommandDefinitions()).toEqual([
      {
        name: 'dynamic',
        content: 'Run dynamic command',
        description: 'Dynamic command dynamic',
        ...ACTIVE_WINDOW,
      },
    ]);
  });
});
