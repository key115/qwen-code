import { describe, expect, it } from 'vitest';
import {
  DINGTALK_INTERACTIVE_CARD_TIMEOUT_EXCLUSIVE_MINIMUM,
  DINGTALK_INTERACTIVE_CARD_TIMEOUT_MAXIMUM_MS,
  parseDingtalkCardCallback,
  parseDingtalkInteractiveCardConfig,
} from './interactive-card-types.js';
import * as interactiveCardTypes from './interactive-card-types.js';
import { plugin } from './index.js';

// 【補足】このファイルの役割: interactive-card-types.ts のテスト。
// DingTalk（钉钉）の「インタラクティブカード」（ステータス表示・質問・権限確認のカード）に関する
//   1. 設定パーサー parseDingtalkInteractiveCardConfig（チャネル設定 interactiveCards の検証と既定値補完）
//   2. コールバックパーサー parseDingtalkCardCallback / parseDingtalkCardActorId
//      （ユーザーがカードのボタンを押したときに DingTalk から届く JSON の解釈）
// を検証する。どちらも DingtalkAdapter.ts から呼ばれる。コールバックは外部から届く信頼できない入力
// なので、「不正なら undefined を返して何もしない（fail closed）」「操作者 ID は偽装できない
// トップレベルの値だけを信用する」ことが重要なテスト観点になっている。

describe('interactive card config', () => {
  // 【補足】管理 UI 用の設定記述子（index.ts の plugin.management.fields）と実行時パーサーの整合性チェック。
  // 記述子側の timeoutMs の exclusiveMinimum（この値「より大きい」必要がある下限）が定数と一致すること、
  // そして記述子が許すはずの設定例をパーサーが例外なく受け入れることを確認する。
  // UI では保存できたのに起動時に例外になる、というズレを防ぐため。
  it('keeps management descriptor values compatible with the runtime parser', () => {
    const interactiveCards = plugin.management?.fields.find(
      (field) => field.key === 'interactiveCards',
    );
    const questionCard = interactiveCards?.properties?.find(
      (field) => field.key === 'questionCard',
    );
    const permissionCard = interactiveCards?.properties?.find(
      (field) => field.key === 'permissionCard',
    );
    const timeout = questionCard?.properties?.find(
      (field) => field.key === 'timeoutMs',
    );

    expect(DINGTALK_INTERACTIVE_CARD_TIMEOUT_EXCLUSIVE_MINIMUM).toBe(0);
    expect(
      timeout?.kind === 'number' ? timeout.exclusiveMinimum : undefined,
    ).toBe(DINGTALK_INTERACTIVE_CARD_TIMEOUT_EXCLUSIVE_MINIMUM);
    const permissionTimeout = permissionCard?.properties?.find(
      (field) => field.key === 'timeoutMs',
    );
    expect(
      permissionTimeout?.kind === 'number'
        ? permissionTimeout.exclusiveMinimum
        : undefined,
    ).toBe(DINGTALK_INTERACTIVE_CARD_TIMEOUT_EXCLUSIVE_MINIMUM);
    const descriptorAdmittedSamples = [
      {},
      { enabled: false },
      { statusCard: {} },
      { statusCard: { enabled: false } },
      { questionCard: {} },
      { permissionCard: {} },
      {
        questionCard: {
          enabled: false,
          timeoutMs: DINGTALK_INTERACTIVE_CARD_TIMEOUT_EXCLUSIVE_MINIMUM + 1,
        },
      },
      {
        permissionCard: {
          enabled: false,
          timeoutMs: DINGTALK_INTERACTIVE_CARD_TIMEOUT_EXCLUSIVE_MINIMUM + 1,
        },
      },
    ];
    for (const sample of descriptorAdmittedSamples) {
      expect(() => parseDingtalkInteractiveCardConfig(sample)).not.toThrow();
    }
  });

  // 【補足】設定が無い（undefined）ならカード機能全体は無効（enabled: false）。
  // 空オブジェクト {} でも書かれていれば「使う意思表示（opt-in）」とみなし enabled: true になる。
  // 各カードの既定値は有効、タイムアウトは 270 秒（270_000 ms）。
  it('keeps omitted cards disabled while treating an object as opt-in', () => {
    expect(parseDingtalkInteractiveCardConfig(undefined)).toEqual({
      enabled: false,
      statusCard: { enabled: true },
      questionCard: { enabled: true, timeoutMs: 270_000 },
      permissionCard: { enabled: true, timeoutMs: 270_000 },
    });
    expect(parseDingtalkInteractiveCardConfig({})).toEqual({
      enabled: true,
      statusCard: { enabled: true },
      questionCard: { enabled: true, timeoutMs: 270_000 },
      permissionCard: { enabled: true, timeoutMs: 270_000 },
    });
  });

  // 【補足】各カード（status / question / permission）を個別に有効・無効化でき、指定値がそのまま反映されることを確認する。
  it('supports explicit and independent disabling', () => {
    expect(
      parseDingtalkInteractiveCardConfig({
        enabled: true,
        statusCard: { enabled: false },
        questionCard: { enabled: true, timeoutMs: 1_000 },
        permissionCard: { enabled: false, timeoutMs: 2_000 },
      }),
    ).toEqual({
      enabled: true,
      statusCard: { enabled: false },
      questionCard: { enabled: true, timeoutMs: 1_000 },
      permissionCard: { enabled: false, timeoutMs: 2_000 },
    });
  });

  // 【補足】タイムアウトが 0 以下や無限大、enabled が真偽値でない、カード設定がオブジェクトでない場合は
  // どの項目が悪いか分かるメッセージ（'questionCard.timeoutMs' など）付きで例外を投げることを確認する。
  it('rejects invalid nested values and timeouts', () => {
    expect(() =>
      parseDingtalkInteractiveCardConfig({
        questionCard: {
          timeoutMs: DINGTALK_INTERACTIVE_CARD_TIMEOUT_EXCLUSIVE_MINIMUM,
        },
      }),
    ).toThrow('questionCard.timeoutMs');
    expect(() =>
      parseDingtalkInteractiveCardConfig({
        questionCard: { timeoutMs: Number.POSITIVE_INFINITY },
      }),
    ).toThrow('questionCard.timeoutMs');
    expect(() =>
      parseDingtalkInteractiveCardConfig({ statusCard: { enabled: 'yes' } }),
    ).toThrow('statusCard.enabled');
    expect(() =>
      parseDingtalkInteractiveCardConfig({
        permissionCard: { timeoutMs: 0 },
      }),
    ).toThrow('permissionCard.timeoutMs');
    expect(() =>
      parseDingtalkInteractiveCardConfig({ permissionCard: 'yes' }),
    ).toThrow('permissionCard must be an object');
  });

  // 【補足】Node の setTimeout は 2^31-1 ms（約 24.8 日）を超える遅延を指定すると即座に（1ms で）発火してしまう。
  // そのため上限を超えるタイムアウトは例外にせず上限値に切り詰める（clamp）ことを確認する（下の permission も同様）。
  it('clamps question timeouts at the setTimeout maximum delay', () => {
    expect(
      parseDingtalkInteractiveCardConfig({
        questionCard: {
          timeoutMs: DINGTALK_INTERACTIVE_CARD_TIMEOUT_MAXIMUM_MS + 1,
        },
      }).questionCard.timeoutMs,
    ).toBe(DINGTALK_INTERACTIVE_CARD_TIMEOUT_MAXIMUM_MS);
  });

  it('clamps permission timeouts at the setTimeout maximum delay', () => {
    expect(
      parseDingtalkInteractiveCardConfig({
        permissionCard: {
          timeoutMs: DINGTALK_INTERACTIVE_CARD_TIMEOUT_MAXIMUM_MS + 1,
        },
      }).permissionCard.timeoutMs,
    ).toBe(DINGTALK_INTERACTIVE_CARD_TIMEOUT_MAXIMUM_MS);
  });
});

describe('card callback parser', () => {
  // 【補足】アクション ID が無いなど不完全なコールバックでも、操作者 ID（トップレベルの userId）だけは取り出せることを確認する。
  // DingtalkAdapter.ts は parseDingtalkCardCallback が undefined のときにこれを使い、誰の操作かを記録・判定する。
  // 型定義に無い関数を参照するため、`as unknown as {...}` で一度型を外してから取り出している（関数の存在自体もテスト対象）。
  it('extracts a trusted actor from an otherwise incomplete callback', () => {
    const parseActorId = (
      interactiveCardTypes as unknown as {
        parseDingtalkCardActorId?: (value: unknown) => string | undefined;
      }
    ).parseDingtalkCardActorId;

    expect(parseActorId).toBeTypeOf('function');
    expect(
      parseActorId?.({
        userId: ' actor-1 ',
        value: JSON.stringify({ outTrackId: 'missing-action' }),
      }),
    ).toBe('actor-1');
  });

  // 【補足】value に JSON 文字列として埋め込まれたペイロードを展開し、outTrackId（カードの識別子）、
  // actionId（押されたボタン）、actorId（前後の空白を除去）、formData を正規化して返すことを確認する。
  it('normalizes embedded payloads, owner, action, and form data', () => {
    expect(
      parseDingtalkCardCallback({
        userId: ' owner-1 ',
        value: JSON.stringify({
          outTrackId: 'question-1',
          cardPrivateData: { actionIds: ['submit'] },
          formData: { '0': 'Beijing' },
        }),
      }),
    ).toEqual({
      outTrackId: 'question-1',
      actionId: 'submit',
      actorId: 'owner-1',
      formData: { '0': 'Beijing' },
      hasBusinessPayload: true,
      isCancel: false,
    });
  });

  // 【補足】DingTalk 組み込みのフォームテンプレートが送る別形式（content 内の cardPrivateData.params.form）も
  // 同じ構造に正規化できることを確認する。
  it('parses the built-in form template callback shape', () => {
    expect(
      parseDingtalkCardCallback({
        userId: 'owner-1',
        outTrackId: 'question-1',
        content: JSON.stringify({
          cardPrivateData: {
            actionIds: ['request-1'],
            params: { form: { '0': 'Beijing' } },
          },
        }),
      }),
    ).toEqual({
      outTrackId: 'question-1',
      actionId: 'request-1',
      actorId: 'owner-1',
      formData: { '0': 'Beijing' },
      hasBusinessPayload: true,
      isCancel: false,
    });
  });

  // 【補足】params.user_cancel: 'true' はユーザーのキャンセル操作（isCancel: true）。
  // params.fromConfig のようにフォーム値もキャンセルも無いものは業務的な中身が無い
  // コールバック（hasBusinessPayload: false）として区別し、回答として扱わないようにする。
  it('recognizes the built-in cancel and non-business callback shapes', () => {
    expect(
      parseDingtalkCardCallback({
        userId: 'owner-1',
        outTrackId: 'question-1',
        content: JSON.stringify({
          cardPrivateData: {
            actionIds: ['request-1'],
            params: { user_cancel: 'true' },
          },
        }),
      }),
    ).toMatchObject({
      actionId: 'request-1',
      hasBusinessPayload: true,
      isCancel: true,
    });
    expect(
      parseDingtalkCardCallback({
        userId: 'owner-1',
        outTrackId: 'question-1',
        content: JSON.stringify({
          cardPrivateData: {
            actionIds: ['request-1'],
            params: { fromConfig: true },
          },
        }),
      }),
    ).toMatchObject({
      hasBusinessPayload: false,
      isCancel: false,
    });
  });

  // 【補足】壊れた JSON や操作者 ID の無いコールバックは undefined（= 無視）にする。
  // 判断できない入力で誤って回答や権限許可が実行されないよう「安全側に倒す（fail closed）」設計。
  it('fails closed for malformed or incomplete callbacks', () => {
    expect(parseDingtalkCardCallback('{broken')).toBeUndefined();
    expect(
      parseDingtalkCardCallback({
        value: JSON.stringify({ outTrackId: 'card-1', actionValue: 'stop' }),
      }),
    ).toBeUndefined();
  });

  // 【補足】セキュリティ上重要なテスト。value の中（カード側のデータ）は利用者が細工できる可能性があるため、
  // そこにある userId は信用せず、DingTalk が付与するトップレベルの userId だけを操作者とする。
  // トップレベルに userId が無ければ、埋め込み側に userId があっても undefined になる（なりすまし防止）。
  it('trusts only top-level callback identity fields', () => {
    expect(
      parseDingtalkCardCallback({
        userId: 'real-owner',
        value: JSON.stringify({
          userId: 'spoofed-owner',
          outTrackId: 'card-1',
          actionValue: 'stop',
        }),
      }),
    ).toMatchObject({ actorId: 'real-owner' });
    expect(
      parseDingtalkCardCallback({
        value: JSON.stringify({
          userId: 'spoofed-owner',
          outTrackId: 'card-1',
          actionValue: 'stop',
        }),
      }),
    ).toBeUndefined();
  });
});
