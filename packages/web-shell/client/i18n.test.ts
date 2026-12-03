// 【補足】このファイルの役割: Web Shell の多言語化（i18n）カタログのテスト。
// 対象は client/i18n.tsx の getTranslator()（言語ごとの翻訳関数 t(key, vars) を返す）、
// normalizeLanguage()（ブラウザ等の言語タグ → 対応言語）、languageSettingToWebShellLanguage()
// （デーモン設定の言語値 → 対応言語）など。対応言語は en / zh-CN / zh-TW / ru の 4 つ。
// 【補足】このファイル全体を読むための前提（重要）:
// - 翻訳関数はキー単位でフォールバックする。対象言語にキーが無ければ英語（EN）の文言を返し、
//   EN にも無ければキー文字列そのもの（例: 'goals.workspace'）を返す。
// - そのため「t(key) !== key」は「EN の文言が存在する」ことしか保証しない。
//   中国語・ロシア語の訳が消えても EN が表示されるだけでテストは通ってしまう。
//   訳の存在を確かめるには「zh(key) !== en(key)」のように EN と比較する必要がある。
//   多くのテストがこの 2 段チェックを使っているのはこのため。
// - *.transcript-stub は、会話記録（transcript）表示用の軽量ビルドで本物のカタログと
//   差し替えられる空のスタブ。サイズ削減のためロシア語等を同梱しないことを確認している。
import { describe, expect, it, vi } from 'vitest';
import { formatSubscriptionQuotaDisplay } from '@qwen-code/qwen-code-core/utils/subscription-quota.js';
import {
  WEB_SHELL_LANGUAGES,
  LOCAL_FILES_MESSAGE_KEYS,
  RESTART_RECOVERY_MESSAGE_KEYS,
  CHAT_MESSAGE_KEYS,
  getTranslator,
  languageLabel,
  languageSettingToWebShellLanguage,
  normalizeLanguage,
} from './i18n';
import type { WebShellLanguage } from './i18n';
import { ZH_TW } from './i18n-zh-tw';
import { SIMPLIFIED_ONLY_GLYPHS } from './test/zh-tw-glyphs';
import { CHANNEL_METHOD_PLATFORMS } from './components/channels/channel-platform';
import { RU_PART6 } from './i18n-ru-part6';
import * as ruPart1Stub from './i18n-ru-part1.transcript-stub';
import * as ruPart2Stub from './i18n-ru-part2.transcript-stub';
import * as ruPart3Stub from './i18n-ru-part3.transcript-stub';
import * as ruPart4Stub from './i18n-ru-part4.transcript-stub';
import * as ruPart5Stub from './i18n-ru-part5.transcript-stub';
import * as ruPart6Stub from './i18n-ru-part6.transcript-stub';
import * as ruRemainderStub from './i18n-ru-remainder.transcript-stub';
import * as archivedSessionsStub from './components/sidebar/archived-sessions-messages.transcript-stub';

// getTranslator returns the raw key when EN has no entry. SettingsMessage
// translateSettingText then substitutes the settingsSchema.ts description,
// which still says Enter accepts into the input buffer — wrong in Web Shell,
// where Enter accepts and submits (#9521). A missing EN override is therefore
// silent in the UI and in tests unless the catalog itself is pinned.
//
// 日本語
// EN に項目が無いと getTranslator は生のキーを返す。すると SettingsMessage の
// translateSettingText が settingsSchema.ts の説明文で置き換えるが、その説明は
// 「Enter で候補を入力欄に取り込む」という CLI 向けのままで、Enter で取り込み＋送信する
// Web Shell では誤りになる（#9521）。つまり EN の上書き文言が欠けても UI でもテストでも
// 気づけないので、カタログ自体にキーがあることをここで固定（pin）する。
const FOLLOWUP_SETTING_KEYS = [
  'settings.label.ui.enableFollowupSuggestions',
  'settings.description.ui.enableFollowupSuggestions',
] as const;

// The panel's localization cases compare rendered text against the same
// translator lookup the component performs, so a missing zh entry falls back
// to EN on both sides and they stay green. Parity has to be asserted here,
// key by key, including the strings no panel case renders.
//
// 日本語
// パネル側のローカライズテストは、描画結果を「コンポーネントと同じ翻訳関数の結果」と
// 比べている。zh の項目が欠けると両方とも EN にフォールバックして一致し、テストは通ってしまう。
// そのため各言語に訳が揃っていること（parity）は、パネルのテストで描画されない文言も含めて
// ここでキーごとに検証する必要がある。
// 【補足】WeChat（微信 / weixin）チャネルのログイン画面で使うキー一覧。
const WEIXIN_LOGIN_KEYS = [
  'title',
  'description',
  'loggedIn',
  'loggedOut',
  'login',
  'relogin',
  'logout',
  'refresh',
  'waiting',
  'preparing',
  'scanned',
  'ready',
  'expired',
  'error',
  'credentialsError',
  'unsupported',
  'restartHint',
  'userId',
  'savedAt',
  'qrAlt',
  'openUrl',
].map((suffix) => `channels.weixin.${suffix}`);

// The editor labels live in a different namespace, so the prefix above does
// not reach them. A missing zh `.description` falls back to the plugin's
// hardcoded English sentence rather than to a raw key, which is the silent
// degradation this table exists to catch.
//
// 日本語
// 設定エディタのラベルは別の名前空間（channels.editor.…）にあるため、上の接頭辞では拾えない。
// zh の `.description` が欠けると生のキーではなくプラグインにハードコードされた英文に
// フォールバックするので見た目では気づきにくい。その静かな劣化を検出するための一覧。
const WEIXIN_EDITOR_KEYS = [
  'channels.editor.field.weixin.groupPolicy',
  'channels.editor.field.weixin.groupPolicy.description',
  'channels.editor.field.weixin.groupPolicy.option.disabled',
];

// 【補足】以下の *_KEYS 配列は「全言語に訳が揃っているべきキー」の一覧。
// ブラウザ通知、スケジュールタスクの配信先設定、外部送信チャネル（Webhook 等）の文言。
const BROWSER_NOTIFICATION_KEYS = [
  'label',
  'description',
  'prompt',
  'reply',
  'completed',
  'failed',
  'ended',
  'approval',
  'question',
  'allow',
  'enable',
  'helpEnabled',
  'helpWaiting',
  'helpWhen',
  'helpSystem',
  'helpMac',
  'helpWindows',
  'enabled',
  'disabled',
  'waiting',
  'denied',
  'unavailable',
  'requesting',
  'error',
  'temporary',
].map((suffix) => `browserNotifications.${suffix}`);

const SCHEDULED_TASK_DELIVERY_KEYS = [
  'channel',
  'off',
  'hint',
  'unavailable',
  'discardChanges',
  'perRun',
  'required',
  'whitespace',
  'trimWhitespace',
  'loading',
  'loadingContacts',
  'channelsFailed',
  'noChannels',
  'targetUnavailable',
  'notObserved',
  'suggestion',
  'manual',
  'contactsFailed',
  'suggestionsHint',
  'type',
  'id',
  'user',
  'chat',
  'cardPrefix',
  'configuredGroupHint',
  'configuredEndpointHint',
  'endpoint',
  'configuredHint',
  'useConfiguredDestination',
  'differentConfiguredDestination',
].map((suffix) => `scheduledTasks.delivery.${suffix}`);

const OUTBOUND_CHANNEL_KEYS = [
  'method.title',
  'method.description',
  'method.applicationBot',
  'method.applicationBot.description',
  'method.webhook',
  'method.webhook.description',
  'status.readyToSend',
  'statusDescription.readyToSend',
  'statusDescription.notReadyToSend',
  'statusDescription.outbound',
  'editor.field.webhook.webhookUrl',
  'editor.field.webhook.webhookUrl.description',
  'editor.field.webhook.signingSecret',
  'editor.field.webhook.signingSecret.description',
  'platform.name.generic-webhook',
  'editor.field.genericWebhook.webhookUrl',
  'editor.field.genericWebhook.webhookUrl.description',
  'editor.field.genericWebhook.bearerToken',
  'editor.field.genericWebhook.bearerToken.description',
  'editor.field.genericWebhook.allowPrivateNetwork',
  'editor.field.genericWebhook.allowPrivateNetwork.description',
  'editor.field.genericWebhook.networkDescription',
].map((suffix) => `channels.${suffix}`);

// 【補足】主に en / zh-CN を中心に、画面ごとの文言が各カタログに揃っているか、
// 変数埋め込み（{{count}} 等）や複数形が正しいかを検証するグループ。
describe('web-shell i18n catalog', () => {
  it.each([
    ['sessionsOverview.restoreWorktree', 'Восстановить снимок'],
    [
      'sessionsOverview.restoreWorktreeUnavailable',
      'Снимок недоступен для этого рабочего пространства',
    ],
    ['sessionsOverview.restoringWorktree', 'Восстановление…'],
    [
      'sessionsOverview.restoreWorktreeFailed',
      'Не удалось восстановить снимок',
    ],
  ] as const)(
    // 【補足】it.each は表の各行でテストを繰り返す（JUnit の @ParameterizedTest 相当）。
    // %s には各行の第 1 要素（キー）が入る。翻訳関数経由と RU_PART6 直接の両方で同じ訳になるか確認。
    'provides the Russian %s entry through the locale resolver',
    (key, expected) => {
      expect(getTranslator('ru')(key)).toBe(expected);
      expect(RU_PART6[key]).toBe(expected);
    },
  );

  it('provides the traditional Chinese retention setting', () => {
    expect(getTranslator('zh-TW')('settings.label.worktree.maxRetained')).toBe(
      '保留的會話 Worktree 上限',
    );
    expect(
      getTranslator('zh-TW')('settings.description.worktree.maxRetained'),
    ).toContain('設為 0 只關閉自動清掃，不禁止明確復原快照');
  });

  it('labels the incremental session expansion with its count in both locales', () => {
    expect(getTranslator('en')('sidebar.showMoreSessions', { count: 10 })).toBe(
      'Show 10 more',
    );
    expect(
      getTranslator('zh-CN')('sidebar.showMoreSessions', { count: 10 }),
    ).toBe('再显示 10 个');
    expect(
      getTranslator('zh-CN')('sidebar.showMoreSessions', { count: 3 }),
    ).toBe('再显示 3 个');
  });

  it('localizes the scheduled-task workspace host-lock hint', () => {
    expect(getTranslator('en')('scheduledTasks.workspaceFixedByHost')).toBe(
      'Fixed by host',
    );
    expect(getTranslator('zh-CN')('scheduledTasks.workspaceFixedByHost')).toBe(
      '由宿主固定',
    );
  });

  it('localizes the Goals workspace picker label in every catalog that translates the dialog', () => {
    // The ru catalog translates the whole Goals dialog; leaving the picker
    // label English would strand one untranslated string mid-surface.
    // （訳）ru カタログは Goals ダイアログ全体を翻訳しているので、ワークスペース選択の
    // ラベルだけ英語のままだと画面の途中に未翻訳の文言が 1 つ取り残されてしまう。
    const en = getTranslator('en')('goals.workspace');
    expect(en).toBe('Workspace');
    expect(getTranslator('zh-CN')('goals.workspace')).not.toBe(en);
    expect(getTranslator('ru')('goals.workspace')).not.toBe(en);
    // Compare against the EN string, not the raw key: the translator falls
    // back to EN for a missing entry, so a raw-key comparison would pass
    // even if the zh/ru entry were deleted.
    // （訳）生のキーではなく EN の文字列と比較する。項目が無いと翻訳関数は EN に
    // フォールバックするため、キーとの比較では zh/ru の項目が削除されても通ってしまう。
    const enSkipped = getTranslator('en')('goals.workspacesSkipped', {
      count: 2,
    });
    for (const language of ['zh-CN', 'ru'] as const) {
      expect(
        getTranslator(language)('goals.workspacesSkipped', { count: 2 }),
      ).not.toBe(enSkipped);
    }
    // Full-string pins: the noun must agree with the count AND the predicate
    // must be grammatical for every count. The impersonal "Не показано: N …"
    // form avoids the neuter-vs-feminine clash a quantified singular subject
    // would create ("1 рабочая область не показано" is ungrammatical).
    // （訳）文字列全体を固定する。名詞が数と一致し、かつ述語もどの数でも文法的に正しい必要がある。
    // 非人称の「Не показано: N …（表示されていない: N …）」形にすることで、数詞付き単数主語に
    // すると起きる中性/女性形の不一致（"1 рабочая область не показано" は非文法的）を避けている。
    expect(getTranslator('ru')('goals.workspacesSkipped', { count: 1 })).toBe(
      'Не показано: 1 рабочая область (нет доверия или удалённый доступ).',
    );
    expect(getTranslator('ru')('goals.workspacesSkipped', { count: 5 })).toBe(
      'Не показано: 5 рабочих областей (нет доверия или удалённый доступ).',
    );
    // zh terminology must match the catalog: the sibling scheduled-task
    // error spells the same condition 不受信任, not the clipped 未受信.
    // （訳）zh の用語はカタログ内で統一する。同種のスケジュールタスクのエラーでは同じ状態を
    // 省略形の「未受信」ではなく「不受信任（信頼されていない）」と表記している。
    const zh = getTranslator('zh-CN');
    expect(zh('goals.workspacesSkipped', { count: 2 })).toBe(
      '有 2 个工作区未显示（不受信任或远程）。',
    );
    expect(zh('goals.error.workspaceUnavailable')).toBe(
      '所选工作区不可用或不受信任。',
    );
    const enUnavailable = getTranslator('en')(
      'goals.error.workspaceUnavailable',
    );
    for (const language of ['zh-CN', 'ru'] as const) {
      expect(
        getTranslator(language)('goals.error.workspaceUnavailable'),
      ).not.toBe(enUnavailable);
    }
  });

  it('localizes the Goals-page affordance and budget-row labels in every catalog', () => {
    // The budget rows render these labels in all three locales; a missing
    // zh/ru entry would silently fall back to EN mid-surface. Full-string
    // pins, not just != EN, so a wrong translation reds too.
    // （訳）予算（budget）行はこれらのラベルを 3 言語すべてで表示する。zh/ru の項目が欠けると
    // 画面の途中で静かに EN に戻ってしまう。「EN と違う」だけでなく文字列全体を固定するので、
    // 誤訳が入った場合もテストが失敗（赤）になる。
    expect(getTranslator('en')('goals.viewAll')).toBe('View all goals');
    expect(getTranslator('zh-CN')('goals.viewAll')).toBe('查看全部目标');
    expect(getTranslator('ru')('goals.viewAll')).toBe('Все цели');
    expect(getTranslator('en')('goals.budget.turns')).toBe('Turns');
    expect(getTranslator('zh-CN')('goals.budget.turns')).toBe('轮数');
    expect(getTranslator('ru')('goals.budget.turns')).toBe('Ходы');
    expect(getTranslator('en')('goals.budget.tokens')).toBe('Tokens');
    expect(getTranslator('zh-CN')('goals.budget.tokens')).toBe('Tokens');
    expect(getTranslator('ru')('goals.budget.tokens')).toBe('Токены');
    expect(getTranslator('en')('goals.budget.time')).toBe('Active time');
    expect(getTranslator('zh-CN')('goals.budget.time')).toBe('活跃时长');
    expect(getTranslator('ru')('goals.budget.time')).toBe('Активное время');
  });

  it('localizes the sidebar goal marker label in every catalog', () => {
    // The marker's accessible name composes the localized status word with
    // the objective; a missing zh/ru entry would fall back to EN mid-label.
    // （訳）サイドバーの目標マーカーのアクセシブルネーム（スクリーンリーダーが読む名前）は、
    // 翻訳済みの状態語と目標文を組み合わせて作る。zh/ru が欠けるとラベルの一部だけ EN になる。
    for (const [language, expected] of [
      ['en', 'Goal: Paused — ship it'],
      ['zh-CN', '目标：已暂停 — ship it'],
      ['ru', 'Цель: Пауза — ship it'],
    ] as const) {
      const t = getTranslator(language);
      expect(
        t('sidebar.sessionGoal', {
          status: t('goal.status.paused'),
          objective: 'ship it',
        }),
      ).toBe(expected);
    }
  });

  // 【補足】ここから数件は「キー一覧をループし、EN が存在し（!== key）、zh が存在し（!== key）、
  // zh が EN のコピペでない（!== en）」ことを確かめるパリティ（訳の揃い）チェック。
  it('keeps every scheduled-task delivery translation in both locales', () => {
    const en = getTranslator('en');
    const zh = getTranslator('zh-CN');
    for (const key of SCHEDULED_TASK_DELIVERY_KEYS) {
      expect(en(key)).not.toBe(key);
      expect(zh(key)).not.toBe(key);
      expect(zh(key)).not.toBe(en(key));
    }
    expect(zh('scheduledTasks.delivery.perRun')).toContain(
      '每次新会话不支持频道投递',
    );
  });

  it('keeps the outbound Channel translations in both locales', () => {
    const en = getTranslator('en');
    const zh = getTranslator('zh-CN');
    for (const key of OUTBOUND_CHANNEL_KEYS) {
      expect(en(key)).not.toBe(key);
      expect(zh(key)).not.toBe(key);
      expect(zh(key)).not.toBe(en(key));
    }
  });

  it('keeps the daemon-status SSE admission label translated in zh and ru', () => {
    // The status dialog renders this label in every shipped locale. The
    // translator falls back to EN per key, so a deleted zh/ru entry would
    // silently show English mid-surface — compare against en(key), not the
    // raw key (issue #17554 review R1-3).
    // （訳）デーモン状態ダイアログはこのラベル（SSE 接続の受け入れ状況）を全言語で表示する。
    // 翻訳関数はキー単位で EN にフォールバックするため、zh/ru が消えても静かに英語表示になる。
    // よって生のキーではなく en(key) と比較する（issue #17554 のレビュー指摘 R1-3）。
    const key = 'daemon.transport.sseAdmission';
    const en = getTranslator('en')(key);
    expect(en).not.toBe(key);
    for (const language of ['zh-CN', 'ru'] as const) {
      const value = getTranslator(language)(key);
      expect(value).not.toBe(key);
      expect(value).not.toBe(en);
    }
  });

  it('keeps every change-overview translation in both locales', () => {
    const en = getTranslator('en');
    const zh = getTranslator('zh-CN');
    const keys = [
      'changeOverview.title',
      'changeOverview.uncommitted',
      'changeOverview.loading',
      'changeOverview.notGit',
      'changeOverview.loadFailed',
      'changeOverview.empty',
      'changeOverview.files',
      'changeOverview.prUnavailable',
      'changeOverview.prUnavailableCli',
      'changeOverview.prUnavailableRoute',
      'changeOverview.refresh',
      'changeOverview.openPr',
      'changeOverview.description',
      'changeOverview.hiddenFiles',
      'changeOverview.hiddenCommits',
    ];
    for (const key of keys) {
      // zh against en, not against the key: the translator falls back to EN
      // per key, so a deleted zh entry would otherwise pass silently.
      // （訳）zh はキーではなく en と比較する。キー単位で EN にフォールバックするため、
      // そうしないと zh の項目が削除されても気づかずに通ってしまう。
      expect(en(key, { count: 2 })).not.toBe(key);
      expect(zh(key, { count: 2 })).not.toBe(key);
      expect(zh(key, { count: 2 })).not.toBe(en(key, { count: 2 }));
    }
  });

  // 【補足】英語の単数/複数（1 file / 2 files）が count に応じて切り替わることの確認。
  it('pluralises the change-overview count strings at count 1', () => {
    const en = getTranslator('en');
    expect(en('changeOverview.files', { count: 1 })).toBe('1 file');
    expect(en('changeOverview.files', { count: 2 })).toBe('2 files');
    expect(en('changeOverview.hiddenFiles', { count: 1 })).toBe(
      '…and 1 more file',
    );
    expect(en('changeOverview.hiddenFiles', { count: 3 })).toBe(
      '…and 3 more files',
    );
  });

  it.each(WEB_SHELL_LANGUAGES)(
    // 【補足】複数プラットフォーム（DingTalk/Feishu/WeCom 等）で共有する文言に特定の
    // プラットフォーム名がハードコードされていないこと、{{platform}} が埋め込まれることを全言語で確認。
    'keeps shared connection and webhook copy platform-neutral in %s',
    (language) => {
      const t = getTranslator(language);
      for (const key of [
        'channels.method.title',
        'channels.method.description',
        'channels.method.webhook.description',
        'channels.editor.field.webhook.webhookUrl.description',
        'channels.editor.field.webhook.signingSecret.description',
      ]) {
        expect(t(key)).not.toBe(key);
        expect(t(key)).not.toMatch(/DingTalk|钉钉|Feishu|飞书|WeCom|企业微信/i);
      }
      for (const key of [
        'channels.method.title',
        'channels.method.description',
      ]) {
        expect(t(key, { platform: 'Example platform' })).toContain(
          'Example platform',
        );
      }
    },
  );

  // 【補足】CHANNEL_METHOD_PLATFORMS（チャネル接続方法の選択肢）に登場する全プラットフォームに
  // 表示名のキーが全言語で定義されていることを確認（追加漏れ検出）。
  it('defines names for every grouped channel platform', () => {
    for (const platform of new Set(Object.values(CHANNEL_METHOD_PLATFORMS))) {
      if (!platform) continue;
      const key = `channels.platform.name.${platform.type}`;
      for (const language of WEB_SHELL_LANGUAGES) {
        expect(getTranslator(language)(key)).not.toBe(key);
      }
    }
  });

  it.each([
    { type: 'dingtalk', english: 'DingTalk', chinese: '钉钉' },
    { type: 'feishu', english: 'Feishu', chinese: '飞书' },
    { type: 'wecom', english: 'WeCom', chinese: '企业微信' },
  ])('localizes $type in the connection chooser', (platform) => {
    for (const language of ['en', 'zh-CN'] as const) {
      const t = getTranslator(language);
      const name = t(`channels.platform.name.${platform.type}`);
      expect(name).toBe(
        language === 'zh-CN' ? platform.chinese : platform.english,
      );
      expect(t('channels.method.title', { platform: name })).toContain(name);
      expect(t('channels.method.description', { platform: name })).toContain(
        name,
      );
    }
  });

  it('keeps the channel range message spacing in both locales', () => {
    const en = getTranslator('en');
    const zh = getTranslator('zh-CN');
    const key = 'channels.editor.validation.outOfRange';

    // The exclusive-floor shapes predate the inclusive bound. Folding the
    // lower clause into one variable moved a space inside the interpolation
    // and silently changed these two existing zh strings; pin them verbatim.
    // （訳）「min より大きい」（下限を含まない）形式は、「以上」（下限を含む）形式より前からある。
    // 下限部分を 1 つの変数にまとめた際に埋め込み内の空白位置がずれ、既存の zh 文字列 2 つが
    // 静かに変わってしまったことがあるので、ここで一字一句固定する。
    expect(zh(key, { min: 0, max: 86_400_000 })).toBe(
      '请输入大于 0 且不超过 86400000 的数字。',
    );
    expect(zh(key, { min: 0 })).toBe('请输入大于 0 的数字。');
    expect(zh(key, { max: 4 })).toBe('请输入不超过 4 的数字。');
    expect(en(key, { min: 0, max: 86_400_000 })).toBe(
      'Enter a number greater than 0 and at most 86400000.',
    );

    // The inclusive floor is worded differently but padded the same way.
    // （訳）下限を含む場合は言い回しが違うが、空白の入れ方は同じにする。
    expect(zh(key, { minInclusive: 0, max: 5000 })).toBe(
      '请输入不小于 0 且不超过 5000 的数字。',
    );
    expect(zh(key, { minInclusive: 0 })).toBe('请输入不小于 0 的数字。');
    expect(en(key, { minInclusive: 0, max: 5000 })).toBe(
      'Enter a number at least 0 and at most 5000.',
    );
  });

  it('keeps every WeChat login translation in both locales', () => {
    const en = getTranslator('en');
    const zh = getTranslator('zh-CN');
    for (const key of [...WEIXIN_LOGIN_KEYS, ...WEIXIN_EDITOR_KEYS]) {
      const vars = { id: 'wx-user-1', time: '2026-11-09 10:00' };
      expect(en(key, vars)).not.toBe(key);
      expect(zh(key, vars)).not.toBe(key);
      // zh against en, not zh against the key: the translator falls back to
      // EN per key, so a deleted zh entry would otherwise pass both checks.
      // （訳）zh はキーではなく en と比較する。キー単位で EN にフォールバックするので、
      // zh の項目が消えても上の 2 つのチェックは両方通ってしまうため。
      expect(zh(key, vars)).not.toBe(en(key, vars));
    }
  });

  it('keeps every browser notification translation in both locales', () => {
    const en = getTranslator('en');
    const zh = getTranslator('zh-CN');
    for (const key of BROWSER_NOTIFICATION_KEYS) {
      const english = en(key, { text: 'Task' });
      const chinese = zh(key, { text: 'Task' });
      expect(english).not.toBe(key);
      expect(chinese).not.toBe(key);
      expect(chinese).not.toBe(english);
    }
    expect(en('browserNotifications.prompt', { text: 'Task' })).toBe(
      'Prompt: Task',
    );
    expect(zh('browserNotifications.reply', { text: 'Task' })).toBe(
      '回复：Task',
    );
  });

  it('keeps every local files translation in both locales (R1-11)', () => {
    const en = getTranslator('en');
    const zh = getTranslator('zh-CN');
    // The enumeration itself is load-bearing: the loop below cannot observe
    // its own source being replaced by the old hardcoded subset, so pin keys
    // outside that subset here.
    // （訳）キー一覧そのものが重要。下のループは、一覧の作り方が昔のハードコードされた部分集合に
    // 戻されても気づけないので、その部分集合に含まれないキーが入っていることをここで固定する。
    expect(LOCAL_FILES_MESSAGE_KEYS).toContain('localFiles.status.connected');
    expect(LOCAL_FILES_MESSAGE_KEYS).toContain(
      'localFiles.blocker.unsupportedDaemon',
    );
    // Derived from the EN catalog, not a hardcoded subset: a new localFiles
    // key enters the parity check automatically. The vars bag feeds the
    // function-valued entries (tools/gestureToast/insecureContext); string
    // entries ignore it.
    // （訳）一覧は EN カタログから自動生成しており、ハードコードした部分集合ではない。
    // そのため localFiles のキーを新しく追加すると自動でパリティチェック対象になる。
    // vars は値が関数になっている項目（tools/gestureToast/insecureContext）に渡す引数で、
    // 文字列の項目では無視される。
    const vars = { count: 2, name: 'proj', localPort: 8080 };
    for (const key of LOCAL_FILES_MESSAGE_KEYS) {
      expect(en(key, vars)).not.toBe(key);
      expect(zh(key, vars)).not.toBe(key);
      // zh against en, not zh against the key: the translator falls back to EN
      // per key, so a deleted zh entry (or one pasted with the EN text) would
      // otherwise pass. Several of these are never rendered by a panel case.
      // （訳）zh はキーではなく en と比較する。そうしないと zh の項目が削除された場合
      // （または EN の文言がそのまま貼られた場合）でも通ってしまう。これらのいくつかは
      // パネルのテストで一度も描画されないので、ここが唯一の検出手段になる。
      expect(zh(key, vars)).not.toBe(en(key, vars));
    }
    // Both locales must interpolate the directory name, not drop it (R4-4).
    // （訳）どちらの言語でもディレクトリ名を埋め込むこと（落とさないこと）（レビュー指摘 R4-4）。
    expect(en('localFiles.gestureToast', vars)).toContain('proj');
    expect(zh('localFiles.gestureToast', vars)).toContain('proj');
    // The insecure-context instruction is function-valued too: pin its
    // local-port branch in both locales, naming the same address.
    // （訳）非セキュアコンテキスト（HTTPS でない等でブラウザ API が使えない状態）の案内文も
    // 関数値。localPort がある場合の分岐を両言語で固定し、同じアドレスを示すことを確認する。
    const portVars = { localPort: 8080 };
    const enPort = en('localFiles.blocker.insecureContext', portVars);
    const zhPort = zh('localFiles.blocker.insecureContext', portVars);
    expect(enPort).toContain('http://localhost:8080');
    expect(zhPort).toContain('http://localhost:8080');
    expect(zhPort).not.toBe(enPort);
  });

  it('keeps the chat.* composer error strings localized in every catalog', () => {
    const en = getTranslator('en');
    // Derived from the EN catalog, not a hardcoded subset, so a new chat.* key
    // enters the parity check automatically; pin one known key so the derivation
    // cannot quietly be replaced by a subset.
    // （訳）一覧は EN カタログから自動生成するので、新しい chat.* キーは自動でチェック対象になる。
    // 既知のキーを 1 つ固定しておき、自動生成が部分集合に静かに置き換えられないようにする。
    expect(CHAT_MESSAGE_KEYS).toContain('chat.failedToSend');
    // Compare against the EN value, not the raw key: the translator falls back
    // to EN per key, so a deleted entry (or one pasted with the EN text) would
    // otherwise silently degrade to English.
    // （訳）生のキーではなく EN の値と比較する。そうしないと項目の削除（や EN 文言の貼り付け）が
    // 起きても、静かに英語表示へ劣化するだけで検出できない。
    for (const language of ['zh-CN', 'zh-TW', 'ru'] as const) {
      const translator = getTranslator(language);
      for (const key of CHAT_MESSAGE_KEYS) {
        expect(translator(key)).not.toBe(key);
        expect(translator(key)).not.toBe(en(key));
      }
    }
  });

  it.each([
    [
      'en',
      "You've used up your weekly credits. Your credits are expected to reset in 2 days and 1 hour. Please try again after the reset.",
    ],
    ['zh-CN', '周额度已用完，预计将于2天 1小时后恢复，请在额度恢复后重试。'],
    [
      'ru',
      'Недельный лимит кредитов исчерпан. Ожидается сброс через 2 дня и 1 час. Повторите попытку после сброса.',
    ],
  ] as const)(
    // 【補足】core パッケージの formatSubscriptionQuotaDisplay()（サブスクリプションの週間クレジット
    // 使い切り時のメッセージ整形）に Web Shell の翻訳関数を渡し、各言語で正しく整形されるか確認。
    // vi.spyOn(Date, 'now') で現在時刻を固定し、リセットまでの残り時間（49 時間 = 2 日 1 時間）を
    // 決定的にしている。finally で必ず元に戻す。
    'formats quota data through the %s catalog',
    (language, expected) => {
      const now = Date.parse('2026-11-04T00:00:00Z');
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      try {
        expect(
          formatSubscriptionQuotaDisplay(
            {
              type: 'subscription_quota',
              memberType: 'pro',
              resetAt: now / 1000 + 49 * 3600,
            },
            getTranslator(language),
          ),
        ).toBe(expected);
      } finally {
        clock.mockRestore();
      }
    },
  );

  it('explains missing rewind identities in both locales', () => {
    expect(getTranslator('en')('rewind.identityUnavailable')).toContain(
      'no prompt identity',
    );
    expect(getTranslator('zh-CN')('rewind.identityUnavailable')).toContain(
      '身份',
    );
  });

  it('pluralizes deletion counts and explains unsupported sessions in both locales', () => {
    const en = getTranslator('en');
    expect(en('messageDelete.selected', { count: 1 })).toBe('1 group selected');
    expect(en('messageDelete.selected', { count: 2 })).toBe(
      '2 groups selected',
    );
    expect(en('messageDelete.confirmTitle', { count: 1 })).toBe(
      'Delete 1 message group?',
    );
    expect(en('messageDelete.confirmTitle', { count: 2 })).toBe(
      'Delete 2 message groups?',
    );
    expect(en('messageDelete.unsupported')).toBe(
      'Deleting saved messages is not supported for this session.',
    );
    expect(getTranslator('zh-CN')('messageDelete.unsupported')).toBe(
      '此会话不支持删除已保存的消息。',
    );
    expect(getTranslator('zh-CN')('messageDelete.selected', { count: 2 })).toBe(
      '已选 2 组',
    );
  });

  it('keeps the waiting minigame copy available in both locales', () => {
    for (const language of ['en', 'zh-CN'] as const) {
      const t = getTranslator(language);
      for (const key of [
        'waitingGame.title',
        'waitingGame.openActivity',
        'waitingGame.activityTitle',
        'waitingGame.usageTitle',
        'waitingGame.startGame',
        'waitingGame.backToHeatmap',
        'waitingGame.heatmap',
        'waitingGame.tokens',
        'waitingGame.jumpToMessage',
        'waitingGame.tokenTotal',
        'waitingGame.tokenInput',
        'waitingGame.tokenOutput',
        'waitingGame.tokenCached',
        'waitingGame.tokenContext',
        'waitingGame.tokenEmpty',
        'waitingGame.snakeControls',
        'waitingGame.collapse',
        'waitingGame.region',
        'waitingGame.controls',
        'waitingGame.paused',
        'waitingGame.pausedHint',
        'waitingGame.gameOver',
        'waitingGame.restart',
        'waitingGame.mute',
        'waitingGame.unmute',
      ]) {
        expect(t(key)).not.toBe(key);
      }
    }
    const zh = getTranslator('zh-CN');
    expect(zh('waitingGame.heatmap')).toBe('热力图');
    expect(zh('waitingGame.activityTitle')).toBe('问答热度');
    expect(zh('waitingGame.openActivity')).toBe('打开任务热度');
    expect(zh('waitingGame.score', { score: 100 })).toBe('得分 100');
    expect(zh('waitingGame.cleared', { count: 2, score: 100 })).toBe(
      '消除 2 列 · +100',
    );
  });

  it('keeps task cancellation and elapsed-time copy available in both locales', () => {
    const en = getTranslator('en');
    const zh = getTranslator('zh-CN');
    expect(en('managed.tasks.title')).toBe('Session tasks');
    expect(zh('managed.tasks.title')).toBe('会话任务');
    expect(en('managed.tasks.cancel.stopping')).toBe(
      'Stop requested. Waiting for the task to end.',
    );
    expect(zh('managed.tasks.cancel.stopping')).toBe(
      '停止请求已送达，等待任务结束。',
    );
    expect(en('managed.tasks.seconds', { seconds: 12 })).toBe('12 seconds');
    expect(zh('managed.tasks.seconds', { seconds: 12 })).toBe('12 秒');
  });

  it('keeps filter translations available and pluralizes record counts', () => {
    const en = getTranslator('en');
    expect(en('trajectory.filter.search')).toBe('Search loaded records…');
    expect(getTranslator('zh-CN')('trajectory.filter.search')).toBe(
      '搜索已加载记录…',
    );
    expect(en('trajectory.filter.count', { count: 1 })).toBe('1 match');
    expect(en('trajectory.filter.count', { count: 2 })).toBe('2 matches');
    expect(en('trajectory.filter.truncated', { count: 1 })).toContain(
      '(1 record)',
    );
    expect(en('trajectory.filter.truncated', { count: 2 })).toContain(
      '(2 records)',
    );
  });
  // 【補足】ファイル冒頭 FOLLOWUP_SETTING_KEYS のコメント参照。EN に Web Shell 用の上書き文言があることを確認。
  it('keeps the follow-up suggestion setting copy overridden in EN', () => {
    const t = getTranslator('en');
    for (const key of FOLLOWUP_SETTING_KEYS) {
      expect(t(key)).not.toBe(key);
    }
  });

  // The daemon validates a saved voice only while Live Voice is on; the copy
  // must not promise an unconditional check, in either locale.
  // （訳）デーモンが保存済みの音声（voice）を検証するのは Live Voice がオンのときだけなので、
  // どちらの言語でも「常に検証する」と約束するような文言にしてはいけない。
  it('states the provider-validation condition on the voice hint', () => {
    expect(getTranslator('en')('settings.liveSetup.voiceHint')).toContain(
      'when Live Voice is on',
    );
    expect(getTranslator('zh-CN')('settings.liveSetup.voiceHint')).toContain(
      '开启 Live Voice 时',
    );
  });

  it('carries the next-call hint in both locales', () => {
    // Content assertions, not just presence: a missing zh-CN entry falls
    // back to the EN copy, which a not-the-key check cannot catch.
    // （訳）存在チェックではなく内容をチェックする。zh-CN が欠けると EN の文言に
    // フォールバックし、「キーと違う」チェックでは検出できないため。
    expect(getTranslator('en')('settings.liveSetup.appliesNextCall')).toContain(
      'next call',
    );
    expect(
      getTranslator('zh-CN')('settings.liveSetup.appliesNextCall'),
    ).toContain('下一次通话');
  });

  // The model hint points at the picker's custom entry by name; keep the two
  // strings in step in both locales.
  // （訳）モデル欄のヒント文は、選択肢の「カスタム」項目を名前で指している。
  // 両言語でこの 2 つの文字列を揃えておくこと。
  it('names the custom model entry in the model hint', () => {
    for (const language of ['en', 'zh-CN'] as const) {
      const t = getTranslator(language);
      expect(t('settings.liveSetup.modelHint')).toContain(
        t('settings.liveSetup.modelCustom'),
      );
    }
  });

  // A locale outside the shipped union (the provider is typed, but the
  // runtime value is not checked) must resolve from the EN table: content
  // assertions, so a mutation of the EN entry itself is caught.
  // （訳）対応言語のユニオン型に含まれない言語（型上は制限されているが実行時の値は検査されない）は
  // EN の表から解決されなければならない。内容で比較するので EN 項目自体が改変されても検出できる。
  // 【補足】`'fr' as unknown as WebShellLanguage` は型チェックを意図的にすり抜けて不正値を渡す書き方
  // （Java の無理なキャストに近い）。外部入力が型どおりとは限らない状況を再現している。
  it('falls back to EN for a language outside the shipped union', () => {
    const t = getTranslator('fr' as unknown as WebShellLanguage);
    expect(t('managed.tasks.title')).toBe('Session tasks');
    expect(t('trajectory.filter.search')).toBe('Search loaded records…');
    expect(t('messageDelete.selected', { count: 2 })).toBe('2 groups selected');
    expect(t('welcome.prompt')).not.toBe('welcome.prompt');
  });
});

// ru is a full shipped catalog. These pins guard the normalizer branches,
// Goal pluralisation, and that chrome keys resolve from RU rather than EN.
//
// 日本語
// ru は完全に同梱された（正式対応の）カタログ。ここでは言語名正規化の分岐、Goal 関連の
// 複数形、画面の枠組み（chrome: ボタンやメニュー等）のキーが EN ではなく RU から解決されることを守る。
// 【補足】ロシア語の複数形は 3 種類（1・21… / 2〜4・22… / 5〜20・11…）あり、英語の単複より複雑。
describe('web-shell ru locale', () => {
  it.each([
    'scheduledTasks.delivery.configuredEndpointHint',
    'scheduledTasks.delivery.endpoint',
    'channels.editor.field.genericWebhook.webhookUrl',
    'channels.editor.field.genericWebhook.webhookUrl.description',
    'channels.editor.field.genericWebhook.bearerToken',
    'channels.editor.field.genericWebhook.bearerToken.description',
    'channels.editor.field.genericWebhook.allowPrivateNetwork',
    'channels.editor.field.genericWebhook.allowPrivateNetwork.description',
    'channels.editor.field.genericWebhook.networkDescription',
  ])('localizes Generic Webhook copy in Russian: %s', (key) => {
    const translated = getTranslator('ru')(key);
    expect(translated).not.toBe(key);
    expect(translated).not.toBe(getTranslator('en')(key));
  });

  it('keeps the Generic Webhook platform name unchanged in Russian', () => {
    expect(RU_PART6['channels.platform.name.generic-webhook']).toBe(
      'Generic Webhook',
    );
    expect(getTranslator('ru')('channels.platform.name.generic-webhook')).toBe(
      'Generic Webhook',
    );
  });

  it('normalizes ru spellings to ru and leaves the en/zh mappings untouched', () => {
    for (const value of [
      'ru',
      'ru-ru',
      'ru_ru',
      'russian',
      'русский',
      'RU',
      ' RU-RU ',
      // Region-qualified Russian must not fall through to en.
      // （訳）地域付きのロシア語タグ（ru-UA 等）も en に落ちてはいけない。
      'ru-UA',
      'ru-KZ',
      'ru-BY',
      'ru-MD',
    ]) {
      expect(normalizeLanguage(value)).toBe('ru');
    }
    expect(normalizeLanguage('en')).toBe('en');
    expect(normalizeLanguage('EN-US')).toBe('en');
    expect(normalizeLanguage('zh')).toBe('zh-CN');
    expect(normalizeLanguage('zh-cn')).toBe('zh-CN');
    expect(normalizeLanguage('zh_cn')).toBe('zh-CN');
    expect(normalizeLanguage('zh-TW')).toBe('zh-TW');
    expect(normalizeLanguage('zh_TW')).toBe('zh-TW');
    expect(normalizeLanguage('zh-Hant')).toBe('zh-TW');
    expect(normalizeLanguage('zh-HK')).toBe('zh-TW');
    // Region- and script-qualified Traditional tags reach the same catalog.
    // （訳）地域や文字体系（script）付きの繁体字タグも同じ zh-TW カタログに解決される。
    for (const value of ['zh-MO', 'zh-Hant-TW', 'zh-hk-x', 'zh-mo-x']) {
      expect(normalizeLanguage(value)).toBe('zh-TW');
    }
    // Unrelated locales still collapse to en (fr, ja, … are not shipped).
    // （訳）無関係な言語は en にまとめられる（fr, ja 等は同梱していない）。
    expect(normalizeLanguage('fr-FR')).toBe('en');
    expect(normalizeLanguage('ja-JP')).toBe('en');
    expect(normalizeLanguage(undefined)).toBe('en');
  });

  // 【補足】normalizeLanguage と違い、languageSettingToWebShellLanguage は未対応言語で
  // en ではなく undefined を返す（デーモン設定が未対応なら Web Shell 側の選択を上書きしないため【推測】）。
  it('maps daemon language settings to ru, underscore and region forms included', () => {
    for (const value of [
      'ru',
      'ru-ru',
      'ru_ru',
      'russian',
      'русский',
      'RU',
      'ru-UA',
    ]) {
      expect(languageSettingToWebShellLanguage(value)).toBe('ru');
    }
    expect(languageSettingToWebShellLanguage('zh')).toBe('zh-CN');
    expect(languageSettingToWebShellLanguage('zh-TW')).toBe('zh-TW');
    expect(languageSettingToWebShellLanguage('zh_HK')).toBe('zh-TW');
    expect(languageSettingToWebShellLanguage('en')).toBe('en');
    expect(languageSettingToWebShellLanguage('fr')).toBeUndefined();
  });

  it('lists ru in the picker with the "Русский [ru]" label', () => {
    expect(WEB_SHELL_LANGUAGES).toEqual(['en', 'zh-CN', 'zh-TW', 'ru']);
    expect(languageLabel('ru')).toBe('Русский [ru]');
  });

  it('lists every shipped language in the /language error and usage copy', () => {
    // The /language gate, help and completions derive from WEB_SHELL_LANGUAGES;
    // the error/usage copy must carry the same set in every locale.
    // （訳）/language コマンドの入力検査・ヘルプ・補完候補は WEB_SHELL_LANGUAGES から作られる。
    // エラー文や使い方の文言も、全言語で同じ言語一覧を載せている必要がある。
    for (const language of WEB_SHELL_LANGUAGES) {
      const t = getTranslator(language);
      expect(t('language.invalid')).toContain('en, zh-CN, zh-TW, ru');
      expect(t('language.usage')).toContain('en|zh-CN|zh-TW|ru');
      expect(t('language.usage')).toContain('[--project|--global]');
    }
  });

  it('localizes activity grouping options in Russian', () => {
    const ru = getTranslator('ru');
    const en = getTranslator('en');
    for (const key of [
      'sidebar.groupBy',
      'sidebar.groupWorkspace',
      'sidebar.groupActivityDate',
      'sidebar.groupThisWeek',
      'sidebar.groupLast30Days',
      'sidebar.groupOlder',
      'sidebar.recentConversations',
    ]) {
      expect(ru(key)).not.toBe(en(key));
    }
    expect(en('sidebar.recentConversations')).toBe('Recent conversations');
    expect(getTranslator('zh-CN')('sidebar.recentConversations')).toBe(
      '最近对话',
    );
    expect(ru('sidebar.recentConversations')).toBe('Недавние разговоры');
  });

  it('pluralises turn counters the Russian way', () => {
    const t = getTranslator('ru');
    expect(t('goal.turns', { count: 1 })).toBe('1 ход');
    expect(t('goal.turns', { count: 2 })).toBe('2 хода');
    expect(t('goal.turns', { count: 5 })).toBe('5 ходов');
    expect(t('goal.turns', { count: 11 })).toBe('11 ходов');
    expect(t('goal.turns', { count: 21 })).toBe('21 ход');
    // The budget side pluralises on the budget, not the used count.
    // （訳）「使用数 / 予算」の名詞の複数形は、使用数ではなく予算側の数で決まる。
    expect(t('goal.turnsOfBudget', { count: 1, budget: 1 })).toBe('1 / 1 ход');
    expect(t('goal.turnsOfBudget', { count: 1, budget: 2 })).toBe('1 / 2 хода');
    expect(t('goal.turnsOfBudget', { count: 3, budget: 11 })).toBe(
      '3 / 11 ходов',
    );
  });

  it('pluralises token spend the Russian way', () => {
    const t = getTranslator('ru');
    expect(t('goal.tokens', { used: 1 })).toBe('1 токен');
    expect(t('goal.tokens', { used: 3 })).toBe('3 токена');
    expect(t('goal.tokens', { used: 5 })).toBe('5 токенов');
    expect(t('goal.tokens', { used: 11 })).toBe('11 токенов');
    expect(t('goal.tokens', { used: 21 })).toBe('21 токен');
  });

  it('pluralises the token budget on the budget, not the used count', () => {
    const t = getTranslator('ru');
    // Plain numbers: production's abbreviated shape (>= 1000 → '1.2k')
    // coerces to NaN on both arms and would test the coercion, not the
    // operand.
    // （訳）素の数値を使う。本番の省略表記（1000 以上は '1.2k'）を渡すと数値変換で両方とも NaN になり、
    // どちらの値で複数形を決めているかではなく変換の挙動を試すことになってしまうため。
    expect(t('goal.tokensOfBudget', { used: 1, budget: 2 })).toBe(
      '1 / 2 токена',
    );
    expect(t('goal.tokensOfBudget', { used: 3, budget: 11 })).toBe(
      '3 / 11 токенов',
    );
  });

  it('pluralises the goals counter the Russian way', () => {
    const t = getTranslator('ru');
    expect(t('goals.count', { count: 1 })).toBe('1 активная цель');
    expect(t('goals.count', { count: 2 })).toBe('2 активные цели');
    expect(t('goals.count', { count: 5 })).toBe('5 активных целей');
    expect(t('goals.count', { count: 11 })).toBe('11 активных целей');
    expect(t('goals.count', { count: 21 })).toBe('21 активная цель');
  });

  it('renders goals.dropped with the session count and the right plural', () => {
    const t = getTranslator('ru');
    expect(t('goals.dropped', { count: 3 })).toBe(
      'не удалось связаться с 3 сессиями — цели, которые они выполняли, отсутствуют в этом списке.',
    );
    expect(t('goals.dropped', { count: 5 })).toBe(
      'не удалось связаться с 5 сессиями — цели, которые они выполняли, отсутствуют в этом списке.',
    );
    expect(t('goals.dropped', { count: 1 })).toBe(
      'не удалось связаться с 1 сессией — цели, которые они выполняли, отсутствуют в этом списке.',
    );
    // 21 ends in 1: the one-form (instrumental singular) must apply.
    // （訳）21 は 1 で終わるので、単数形（造格単数）が使われなければならない。
    expect(t('goals.dropped', { count: 21 })).toBe(
      'не удалось связаться с 21 сессией — цели, которые они выполняли, отсутствуют в этом списке.',
    );
  });

  it('renders the Goal card from the ru catalog, not from EN', () => {
    const t = getTranslator('ru');
    const en = getTranslator('en');
    expect(t('goal.blocked')).toBe('Цель заблокирована');
    expect(t('goal.lastCheck')).toBe('Последняя проверка');
    expect(t('goal.status.blocked')).toBe('Заблокирована');
    expect(t('goals.title')).toBe('Цели');
    expect(t('goals.empty')).toBe(
      'Нет активных целей. Задайте: /goal <условие>.',
    );
    expect(t('goal.blocked')).not.toBe(en('goal.blocked'));
  });

  // 【補足】設定項目の説明文をロシア語に訳しても、設定名・環境変数名・具体的な値など
  // 重要な詳細が訳文に残っていることを確認する（訳で情報が欠落するのを防ぐ）。
  it.each([
    ['ui.disableWorkflowKeywordTrigger', ['workflow', 'ultracode', 'SDK']],
    ['privacy.usageStatisticsEnabled', ['обновление каталога models.dev']],
    [
      'policy.permissionStrategy',
      ['анонимен', 'X-Qwen-Client-Id', 'outcome:"cancelled"'],
    ],
    [
      'experimental.sessionWorkflow',
      ['По умолчанию выключено', 'подтверждения'],
    ],
    [
      'experimental.emitToolUseSummaries',
      ['интерактивном CLI', 'QWEN_CODE_EMIT_TOOL_USE_SUMMARIES=0'],
    ],
    [
      'tools.toolSearch.threshold',
      ['tools.eager', 'CodeModeOnly', 'tools.visible'],
    ],
  ])('preserves settings schema details in Russian for %s', (key, details) => {
    const t = getTranslator('ru');
    const description = t(`settings.description.${key}`);
    for (const detail of details) {
      expect(description).toContain(detail);
    }
  });

  it('renders chrome from the ru catalog, not from EN', () => {
    const t = getTranslator('ru');
    const en = getTranslator('en');
    expect(t('welcome.prompt')).toBe('Что вы хотите сделать?');
    expect(t('session.new')).toBe('Новая сессия');
    expect(t('sidebar.project')).toBe('Рабочие области');
    expect(t('settings.category.General')).toBe('Общие');
    expect(t('settings.label.ui.theme')).toBe('Тема');
    expect(t('hooks.status.success')).toBe('Успешно');
    expect(t('hooks.status.running')).not.toBe(en('hooks.status.running'));
    expect(t('sidebar.recentSessions')).toBe('Недавние');
    expect(t('activity.title')).toBe('Активность');
    expect(
      t(
        'channels.editor.field.github.boundSessionActions.optionDescription.mention',
      ),
    ).toBe('Вас @упомянули в комментарии');
    expect(t('capacityChoice.capacity', { used: 1, limit: 2 })).not.toBe(
      en('capacityChoice.capacity', { used: 1, limit: 2 }),
    );
    // Unknown in every catalog: the key itself, as in all locales.
    // （訳）どのカタログにも無いキーは、全言語と同様にキーそのものを返す。
    expect(t('no.such.key')).toBe('no.such.key');
  });

  // 【補足】transcript（会話記録の閲覧用）ビルドでは vite.lib.config.ts の差し替え設定により
  // ロシア語カタログが空のスタブに置き換わる。スタブが同じ名前の export を持ち、中身が空であることを確認。
  // export 名がずれると差し替え後にビルドが壊れるので名前も検証している。
  it('drops the Russian catalog from the transcript build', () => {
    expect(Object.keys(ruPart1Stub)).toEqual(['RU_PART1']);
    expect(Object.keys(ruPart2Stub)).toEqual(['RU_PART2']);
    expect(Object.keys(ruPart3Stub)).toEqual(['RU_PART3']);
    expect(Object.keys(ruPart4Stub)).toEqual(['RU_PART4']);
    expect(Object.keys(ruPart5Stub)).toEqual(['RU_PART5']);
    expect(Object.keys(ruPart6Stub)).toEqual(['RU_PART6']);
    expect(ruPart1Stub.RU_PART1).toEqual({});
    expect(ruPart2Stub.RU_PART2).toEqual({});
    expect(ruPart3Stub.RU_PART3).toEqual({});
    expect(ruPart4Stub.RU_PART4).toEqual({});
    expect(ruPart5Stub.RU_PART5).toEqual({});
    expect(ruPart6Stub.RU_PART6).toEqual({});
    expect(Object.keys(ruRemainderStub)).toEqual(['RU_REMAINDER']);
    expect(ruRemainderStub.RU_REMAINDER).toEqual({});
  });
});

// 【補足】繁体字中国語（台湾）カタログのテスト。簡体字カタログ（zh-CN）を機械変換したものではなく、
// 台湾で使う語彙（例: 文件 → 檔案）になっていること、簡体字専用の字形が混入していないことを確認する。
describe('web-shell zh-TW locale', () => {
  it('uses Taiwan Traditional Chinese instead of the Simplified catalog', () => {
    const tw = getTranslator('zh-TW');
    const zh = getTranslator('zh-CN');
    expect(tw('files.title')).toBe('檔案');
    expect(zh('files.title')).toBe('文件');
    expect(tw('files.delete')).toBe('刪除檔案');
    expect(tw('managed.approval.failed')).toContain('審批回答');
    expect(
      tw(
        "You've used up your weekly credits.{{reset}} Please try again after the reset.",
        { reset: '' },
      ),
    ).toContain('週額度');
    expect(languageLabel('zh-TW')).toBe('繁體中文 [zh-TW]');
    expect(tw('language.invalid')).toContain('zh-TW');
  });

  it('resolves the Simplified script and region tags the Traditional side honours', () => {
    for (const tag of [
      'zh-Hans',
      'zh-Hans-CN',
      'zh_SG',
      'zh-sg-x',
      'zh-cn-x',
    ]) {
      expect(normalizeLanguage(tag)).toBe('zh-CN');
      expect(languageSettingToWebShellLanguage(tag)).toBe('zh-CN');
    }
    // Script wins over region: zh-Hant-CN stays Traditional.
    // （訳）地域より文字体系が優先される。zh-Hant-CN（中国本土の繁体字）は繁体字のまま。
    expect(normalizeLanguage('zh-Hant-CN')).toBe('zh-TW');
    expect(languageSettingToWebShellLanguage('zh-Hant-CN')).toBe('zh-TW');
  });

  it('covers every restart-recovery message key without relying on fallbacks', () => {
    expect(
      Object.keys(ZH_TW)
        .filter((key) => key.startsWith('restartRecovery.'))
        .sort(),
    ).toEqual([...RESTART_RECOVERY_MESSAGE_KEYS].sort());
    for (const key of RESTART_RECOVERY_MESSAGE_KEYS) {
      expect(getTranslator('en')(key)).not.toBe(key);
      expect(getTranslator('zh-TW')(key)).not.toBe(key);
    }
  });

  // 【補足】SIMPLIFIED_ONLY_GLYPHS（client/test/zh-tw-glyphs.ts）は簡体字にしか現れない文字の正規表現。
  // 関数値の項目は引数なしで呼んで文字列化してから検査する。
  it('carries no Simplified-only vocabulary in any entry', () => {
    for (const [key, value] of Object.entries(ZH_TW)) {
      const text = typeof value === 'function' ? value({}) : value;
      expect(`${key}: ${text}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
    }
  });

  it('translates the surfaces that would otherwise stay English', () => {
    const tw = getTranslator('zh-TW');
    const ru = getTranslator('ru');
    const en = getTranslator('en');
    for (const key of [
      'sidebar.gitCloneJobGone',
      'channels.editor.field.github.prCommentWatch',
      'channels.editor.field.github.prCommentWatch.description',
      'sidebar.liveVoicePending',
      'memory.lastDream',
      'memory.savedIn',
      'managed.artifactLibrary.title',
      'managed.artifactLibrary.description',
      'managed.artifactLibrary.empty',
      'managed.artifactLibrary.unavailable',
      'managed.artifactLibrary.workspaceGone',
      'managed.artifactLibrary.loadFailed',
      'managed.artifactLibrary.unavailableBadge',
      'managed.artifactLibrary.sessionFallback',
      'managed.artifactLibrary.refresh',
      'managed.artifactLibrary.close',
      'userMessage.automatic.title',
      'workspaceArtifactLibrary.title',
      'workspaceArtifactLibrary.description',
      'workspaceArtifactLibrary.filterPlaceholder',
      'workspaceArtifactLibrary.scanning',
      'workspaceArtifactLibrary.enumerationComplete',
      'workspaceArtifactLibrary.finishedWithErrors',
      'workspaceArtifactLibrary.partialBanner',
      'workspaceArtifactLibrary.empty',
      'workspaceArtifactLibrary.filterEmpty',
      'workspaceArtifactLibrary.persistenceUnavailable',
      'workspaceArtifactLibrary.runtimeUnavailable',
      'workspaceArtifactLibrary.loadFailed',
      'workspaceArtifactLibrary.sessionErrorsTitle',
      'workspaceArtifactLibrary.sessionFallback',
      'workspaceArtifactLibrary.archivedBadge',
      'workspaceArtifactLibrary.activeBadge',
      'workspaceArtifactLibrary.openSession',
      'workspaceArtifactLibrary.jumpToPreview',
      'workspaceArtifactLibrary.loadMore',
      'workspaceArtifactLibrary.refresh',
      'workspaceArtifactLibrary.retry',
    ]) {
      expect(tw(key, { path: '/w' })).not.toBe(en(key, { path: '/w' }));
    }
    expect(getTranslator('zh-CN')('userMessage.automatic.title')).toBe(
      '自动触发',
    );
    expect(ru('userMessage.automatic.title')).toBe(
      'Автоматическое срабатывание',
    );
    expect(tw('userMessage.automatic.title')).toBe('自動觸發');
    expect(tw('sidebar.liveVoicePending')).toBe('語音通話');
    expect(tw('memory.savedIn', { path: '/w' })).toBe('已儲存於 /w');
  });

  it('names the column axis 欄, the row axis 行 and the machine 電腦', () => {
    const tw = getTranslator('zh-TW');
    expect(tw('markdownTable.freezeFirstColumn')).toBe('凍結首欄');
    expect(tw('markdownTable.unfreezeFirstColumn')).toBe('取消凍結首欄');
    expect(tw('markdownTable.hideColumn')).toBe('隱藏欄');
    expect(tw('markdownTable.showHiddenColumns', { count: 2 })).toBe(
      '顯示 2 個隱藏欄',
    );
    expect(tw('markdownTable.column', { index: 3 })).toBe('第 3 欄');
    expect(tw('markdownTable.resizeColumn', { column: 'A' })).toBe(
      '調整 A 欄寬',
    );
    expect(tw('markdownTable.rows', { count: 10 })).toBe('共10行');
    expect(tw('workspaceHost.thisComputer')).toBe('這臺電腦');
    expect(tw('daemon.connection.saved')).toBe('已連線的電腦');
  });

  it('reports only the table truncation that happened', () => {
    const tw = getTranslator('zh-TW');
    const shape = {
      visibleRows: 5,
      totalRows: 10,
      visibleColumns: 3,
      totalColumns: 3,
    };
    expect(tw('echartsChart.tableNotice', { ...shape, omittedRows: 5 })).toBe(
      '顯示 5/10 行',
    );
    expect(
      tw('echartsChart.tableNotice', { ...shape, omittedColumns: 2 }),
    ).toBe('顯示 3/3 欄');
    expect(
      tw('echartsChart.tableNotice', {
        ...shape,
        omittedRows: 5,
        omittedColumns: 2,
      }),
    ).toBe('顯示 5/10 行，3/3 欄');
  });
});

// The catalog checks above pin named key lists, so newly added keys are not
// swept automatically. The touch follow-up keys are pinned here across every
// shipped catalog: a missing entry would silently fall back to EN in the UI.
//
// 日本語
// 上のカタログチェックは名前付きのキー一覧を固定しているため、新しく追加したキーは自動では
// 対象にならない。タッチ端末用のフォローアップ候補操作のキーはここで全言語分を固定する。
// 項目が欠けると UI では静かに EN 表示になってしまうため。
const TOUCH_FOLLOWUP_KEYS = [
  'composerMobile.acceptFollowup',
  'composerMobile.dismissFollowup',
  'composerMobile.caretUp',
  'composerMobile.caretDown',
  'composerMobile.caretRight',
  'composerMobile.insertSlash',
] as const;

describe('touch follow-up catalog parity', () => {
  it('carries the six touch follow-up keys in every shipped catalog', () => {
    for (const key of TOUCH_FOLLOWUP_KEYS) {
      const en = getTranslator('en')(key);
      expect(en).not.toBe(key);
      for (const language of ['zh-CN', 'zh-TW', 'ru'] as const) {
        const translated = getTranslator(language)(key);
        expect(translated).not.toBe(key);
        expect(translated).not.toBe(en);
      }
    }
  });
});

const OUTPUT_LANGUAGE_GATE_KEYS = [
  'language.outputBusy',
  'language.outputGoalBlocked',
] as const;

// 【補足】出力言語の変更が拒否される場面（処理中・Goal 実行中）のメッセージが全言語にあることの確認。
describe('output-language gate catalog parity', () => {
  it('carries both gate messages in every shipped catalog', () => {
    for (const key of OUTPUT_LANGUAGE_GATE_KEYS) {
      const en = getTranslator('en')(key);
      expect(en).not.toBe(key);
      for (const language of ['zh-CN', 'zh-TW', 'ru'] as const) {
        const translated = getTranslator(language)(key);
        expect(translated).not.toBe(key);
        expect(translated).not.toBe(en);
      }
    }
  });
});

// 【補足】デーモン過負荷時にサイドバーへ出す帯のメッセージで、{ratio} 等のプレースホルダが
// 実際の計測値に置き換わり、テンプレートのまま表示されないことを全言語で確認する。
describe('overload strip messages interpolate their readings', () => {
  const vars = { ratio: '2.50', lag: 20, reason: 'cpu_load' };

  it.each(['en', 'zh-CN', 'zh-TW', 'ru'] as const)(
    '%s renders the readings, not the raw template',
    (language) => {
      const t = getTranslator(language);
      const detail = t('sidebar.overloadDetail', vars);
      expect(detail).toContain('2.50');
      expect(detail).toContain('20');
      expect(detail).toContain('cpu_load');
      if (language !== 'en') {
        // Parity: a dropped translation would silently render the EN template.
        // （訳）パリティ確認。訳が欠けると静かに EN のテンプレートで表示されてしまう。
        expect(detail).not.toBe(
          getTranslator('en')('sidebar.overloadDetail', vars),
        );
      }
      expect(detail).not.toContain('{ratio}');
      expect(detail).not.toContain('{lag}');
      expect(detail).not.toContain('{reason}');
      expect(t('sidebar.overloadPaused')).not.toBe('sidebar.overloadPaused');
    },
  );
});

const ARCHIVED_PANEL_KEYS = [
  'sidebar.archivedSearchPlaceholder',
  'sidebar.clearSearch',
  'sidebar.archiveFilterAndSort',
  'sidebar.archiveType',
  'sidebar.archiveTypeAll',
  'sidebar.archiveTypeLocal',
  'sidebar.archiveTypeCloud',
  'sidebar.sortUpdated',
  'sidebar.sortCreated',
  'sidebar.sortAlphabetical',
  'sidebar.allWorkspaces',
  'sidebar.archivedCount',
  'sidebar.archivedCountMore',
  'sidebar.archivedLoadMore',
  'sidebar.archivedFilteredEmpty',
  'sidebar.archivedWorkspaceEmpty',
  'sidebar.clearFilters',
  'sidebar.showAllWorkspaces',
  'sidebar.archivedPaginationHint',
] as const;

// 【補足】アーカイブ済み会話パネルの文言が全言語に揃っていること、zh-TW に簡体字が混ざらないこと、
// transcript ビルド用スタブが空であることを確認する。
describe('archived conversations catalog parity', () => {
  it('carries every archived conversations key in every shipped catalog and keeps transcript stub empty', () => {
    expect(archivedSessionsStub.ARCHIVED_SESSIONS_MESSAGES_EN).toEqual({});
    expect(archivedSessionsStub.ARCHIVED_SESSIONS_MESSAGES_ZH).toEqual({});
    expect(archivedSessionsStub.ARCHIVED_SESSIONS_MESSAGES_RU).toEqual({});
    for (const key of ARCHIVED_PANEL_KEYS) {
      const en = getTranslator('en')(key, { count: 2 });
      expect(en).not.toBe(key);
      for (const language of ['zh-CN', 'zh-TW', 'ru'] as const) {
        const translated = getTranslator(language)(key, { count: 2 });
        expect(translated).not.toBe(key);
        expect(translated).not.toBe(en);
        if (language === 'zh-TW') {
          expect(`${key}: ${translated}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
  });
});

const AUTOFIX_PR_ENTRY_KEYS = [
  'autofixPrWatches.addWatch',
  'autofixPrWatches.resume',
  'autofixPrWatches.resumeHint',
  'autofixPrWatches.restart',
  'autofixPrWatches.restartHint',
  'autofixPrWatches.cleanUp',
  'autofixPrWatches.cleanUpHint',
  'autofixPrWatches.cleanUpNewSessionHint',
  'autofixPrWatches.stopNewSessionHint',
  'autofixPrWatches.resumeFailed',
  'autofixPrWatches.startFailed',
  'autofixPr.action.start',
  'autofixPr.action.startHint',
  'autofixPr.action.resume',
  'autofixPr.action.resumeHint',
  'autofixPr.action.watching',
  'autofixPr.action.fixing',
  'autofixPr.action.retrying',
  'autofixPr.action.needsHuman',
  'autofixPr.action.openWatchHint',
  'autofixPr.sessionTitle',
  'autofixPr.dialog.title',
  'autofixPr.dialog.workspace',
  'autofixPr.dialog.prLabel',
  'autofixPr.dialog.prPlaceholder',
  'autofixPr.dialog.prInvalid',
  'autofixPr.dialog.openPrs',
  'autofixPr.dialog.loadingPrs',
  'autofixPr.dialog.watchedBadge',
  'autofixPr.dialog.mode',
  'autofixPr.dialog.modeWatch',
  'autofixPr.dialog.modeOnce',
  'autofixPr.dialog.every',
  'autofixPr.dialog.everyInvalid',
  'autofixPr.dialog.reply',
  'autofixPr.dialog.instructions',
  'autofixPr.dialog.instructionsPlaceholder',
  'autofixPr.dialog.cancel',
  'autofixPr.dialog.submit',
  'autofixPr.dialog.openWatch',
  'autofixPr.dialog.alreadyWatched',
  'autofixPr.error.workspaceUnavailable',
  'autofixPr.menu.start',
  'autofixPr.menu.resume',
  'autofixPr.menu.openWatch',
  'sidebar.prWatchesActive',
  'sidebar.prWatchesNeedsHuman',
] as const;

// 【補足】PR の自動修正（autofix-pr: PR を監視してレビュー指摘や CI 失敗を自動で直す機能）の
// 各入口（ボタン・ダイアログ・メニュー）の文言が全言語に揃っているかを確認する。
describe('autofix-pr entry points catalog parity', () => {
  it('carries every autofix-pr entry point key in every shipped catalog without simplified-only glyphs in zh-TW', () => {
    const vars = { pr: 42, number: 42, count: 2, status: 'Watching' };
    for (const key of AUTOFIX_PR_ENTRY_KEYS) {
      const en = getTranslator('en')(key, vars);
      expect(en).not.toBe(key);
      for (const language of ['zh-CN', 'zh-TW', 'ru'] as const) {
        const translated = getTranslator(language)(key, vars);
        expect(translated).not.toBe(key);
        expect(translated).not.toBe(en);
        if (language === 'zh-TW') {
          expect(`${key}: ${translated}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
  });
});
