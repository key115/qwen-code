// 【補足】このファイルの役割: QQ チャネルのエントリポイント index.ts が公開する `plugin`
// （ChannelPlugin）のうち、Web 管理画面（qwen serve の channel 管理 API / エディタ）向けの
// 定義をテストする。検証対象は次の 3 つ。
//  1. management.fields: 設定フォームに出す項目の一覧・必須/任意・デフォルト値の書式
//  2. management.validateConfig: groupAllPolicy と他の設定項目の組み合わせ（相互検証）
//  3. management.qrLogin.start: login.ts の startQrLogin が QQ のコネクタを正しく呼び、
//     結果を管理画面用のキー（appID / appSecret）に変換すること
// 利用側: packages/cli/src/serve/channel-management-service.ts などが plugin.management を読む。
import { describe, it, expect, vi, beforeEach } from 'vitest';

// 【補足】vi.hoisted() は vi.mock() より先に評価される値を作るための仕組み。vi.mock() の
// ファクトリはファイル先頭へ巻き上げ（hoist）られて import より前に実行されるため、
// 通常の const で作ったモックは参照できない。ここで作った mockStartQrConnect を
// 下の vi.mock() とテスト本体の両方から使う。
const { mockStartQrConnect } = vi.hoisted(() => ({
  mockStartQrConnect: vi.fn(),
}));

// 【補足】QQ 公式の QR 接続ライブラリをモックに差し替える。実物はネットワークにつなぎ
// QR コードを発行するため、テストでは「どんな引数で呼ばれたか」と「コールバックを
// 呼んだときにどう振る舞うか」だけを確認する。
vi.mock('@tencent-connect/qqbot-connector', () => ({
  qrConnect: vi.fn(),
  startQrConnect: mockStartQrConnect,
}));

import { plugin } from './index.js';

// 【補足】テスト用の小さなヘルパー。`plugin.management!` の `!` は TypeScript の
// 非 null アサーション（「ここでは undefined ではない」とコンパイラに伝えるだけで、実行時チェックはない）。
// `validateConfig?.(config)` はオプショナル呼び出しで、関数が未定義なら undefined を返す。
// validateConfig は問題なしなら undefined、問題ありならエラーメッセージ文字列を返す。
const fields = () => plugin.management!.fields;
const field = (key: string) => fields().find((f) => f.key === key);
const validate = (config: Record<string, unknown>) =>
  plugin.management!.validateConfig?.(config);

// 【補足】設定フォームの項目定義（management.fields）の形を固定するテスト群。
// 管理画面はこの定義から入力 UI を自動生成するため、キー名や default の書式が
// 変わると UI の表示・保存値が静かに壊れる。
describe('QQ management descriptor', () => {
  // 【補足】QQ 固有の項目だけが、決まった順序で並んでいることを確認する。
  // 共通項目（privatePolicy など）はチャネル基盤側が後から自動で付け足すので、
  // ここで宣言すると重複・上書き（shadow）が起きる。それを防ぐための検証。
  it('exposes the QQ-specific config surface without redeclaring shared fields', () => {
    const keys = fields().map((f) => f.key);
    expect(keys).toEqual([
      'appID',
      'appSecret',
      'sandbox',
      'groupAllPolicy',
      'keywordTriggers',
      'allowMention',
      'chatTypes',
      'cron-msg-experimental',
      'bufferFlushLength',
      'maxReconnectAttempts',
      'maxFlushRetries',
      'maxGwRetries',
    ]);
    // These are appended by managementFieldsWithSharedControls(); declaring
    // them here would duplicate or shadow the shared controls.
    // 日本語
    // これらは managementFieldsWithSharedControls() が後から付け足す項目。ここで宣言すると
    // 共通コントロールと重複したり、それを覆い隠したり（shadow）してしまう。
    for (const shared of [
      'privatePolicy',
      'groupPolicy',
      'sessionScope',
      'outputMode',
      'instructions',
    ]) {
      expect(keys).not.toContain(shared);
    }
  });

  // 【補足】appID / appSecret を必須にしないことを確認する。資格情報が空でも QR ログインで
  // 取得できる設計なので、ここが必須になると QR ログインの経路に到達できなくなる。
  // appSecret は kind: 'secret'（画面上で伏せ字表示・マスクされる項目）であることも確認する。
  it('keeps credentials optional so the QR path stays reachable', () => {
    expect(field('appID')?.required).toBeFalsy();
    expect(field('appSecret')?.required).toBeFalsy();
    expect(field('appSecret')?.kind).toBe('secret');
    // The runtime fallback chain must not be short-circuited by a required
    // config field, or parseChannelConfig() rejects before QQChannel exists.
    // 日本語
    // 実行時のフォールバック連鎖（設定値 → 保存済み資格情報 → QR ログイン）が、必須の
    // 設定項目によって途中で打ち切られてはならない。必須にすると QQChannel が生成される前に
    // parseChannelConfig() が設定を拒否してしまう。
    expect(plugin.requiredConfigFields).toEqual([]);
  });

  // 【補足】allowMention（@メンションをそのままエージェントへ渡すか）のデフォルトが
  // 「オン」として、エディタが読める形（文字列 'true'）で宣言されていることを確認する。
  it('declares allowMention default-on in the form the editor reads', () => {
    // QQChannel reads `allowMention !== false`, so an editor that writes the
    // zero value would silently disable mention passthrough. The management
    // editor resolves a boolean default via `field.default === 'true'`, so the
    // string form is load-bearing, not cosmetic.
    // 日本語
    // QQChannel は `allowMention !== false` で判定するため、エディタがゼロ値（false）を書き込むと
    // メンションの受け渡しが黙って無効になってしまう。管理エディタは boolean のデフォルトを
    // `field.default === 'true'` で解釈するので、文字列で書くことは見た目の問題ではなく動作上必須である。
    expect(field('allowMention')?.kind).toBe('boolean');
    expect(field('allowMention')?.default).toBe('true');
  });

  // 【補足】boolean 型の項目すべてで default が boolean 値ではなく文字列になっているかを確認する。
  // 共通エディタが文字列比較で解釈するため、true/false をそのまま書くと正しく読まれない。
  it('declares every boolean default as a string, matching the shared editor', () => {
    for (const key of ['sandbox', 'allowMention', 'cron-msg-experimental']) {
      expect(typeof field(key)?.default).toBe('string');
    }
    expect(field('sandbox')?.default).toBe('false');
    expect(field('cron-msg-experimental')?.default).toBe('false');
  });
});

// 【補足】validateConfig による groupAllPolicy の相互検証テスト群。
// groupAllPolicy は「bot をメンションしていないグループメッセージ」の扱いを決める設定
// （'log' = ログのみ、'keyword' = キーワードで反応、'all' = すべてに返信）。
// 'keyword' / 'all' を実際に動かすには、他の設定も条件を満たしている必要がある:
//  - sessionScope が 'thread'（グループ単位で会話コンテキストを共有）
//  - multiSession（Named Sessions）がオフ
//  - いずれかのグループで requireMention が false（GroupGate がメッセージを捨てない）
// 条件を満たさない設定を保存すると「設定したのに反応しない」状態になるため、保存時に弾く。
// `usable` はこれらの条件を満たす基本設定で、各テストではここから 1 つずつ崩して確認する。
describe('QQ groupAllPolicy cross-field validation', () => {
  const usable = {
    sessionScope: 'thread',
    groups: { '*': { requireMention: false } },
  };

  // 【補足】デフォルトの 'log'（または未指定）なら追加条件なしで通ることを確認する。
  it('accepts the default log policy without extra settings', () => {
    expect(validate({})).toBeUndefined();
    expect(validate({ groupAllPolicy: 'log' })).toBeUndefined();
  });

  // 【補足】'all' のときは sessionScope が 'thread' 以外だとエラー（メッセージに 'Per Thread' を含む）になることを確認する。
  it('requires the thread scope the adapter documents for shared group context', () => {
    // 'single' merges every group and direct message into one context and
    // 'user' fragments groups per sender, so neither is acceptable.
    // 日本語
    // 'single' はすべてのグループと DM を 1 つのコンテキストにまとめてしまい、'user' はグループを
    // 発言者ごとに分断してしまうため、どちらも受け入れられない。
    for (const sessionScope of ['single', 'user', 'chat_thread']) {
      expect(
        validate({
          groupAllPolicy: 'all',
          sessionScope,
          groups: { '*': { requireMention: false } },
        }),
      ).toContain('Per Thread');
    }
  });

  // 【補足】sessionScope が未指定なら plugin.defaultSessionScope（'thread'）とみなされ、
  // エラーにならないことを確認する。保存済み設定に scope が無いケースへの配慮。
  it('treats an absent scope as the plugin default', () => {
    expect(plugin.defaultSessionScope).toBe('thread');
    expect(
      validate({
        groupAllPolicy: 'all',
        groups: { '*': { requireMention: false } },
      }),
    ).toBeUndefined();
  });

  // 【補足】Named Sessions（multiSession: true）と非メンションポリシーの併用を拒否することを確認する。
  it('rejects non-mention policies alongside named sessions', () => {
    // multiSession pins sessionScope to 'user', so the pair is mutually
    // exclusive even when the stored scope still reads 'thread'.
    // 日本語
    // multiSession は sessionScope を 'user' に固定するため、保存された scope が 'thread' のままでも
    // この 2 つは両立しない（相互に排他的）。
    expect(
      validate({ ...usable, groupAllPolicy: 'all', multiSession: true }),
    ).toContain('Named Sessions');
  });

  // 【補足】GroupGate がメッセージを捨ててしまう groups 設定（requireMention が実質 true）なら
  // エラーになることを、未定義・空オブジェクト・空エントリ・明示 true の 4 パターンで確認する。
  it('rejects non-mention policies when the group gate would drop them', () => {
    // requireMention defaults to true in GroupGate, so an absent value must
    // be rejected just like an explicit true.
    // 日本語
    // GroupGate では requireMention のデフォルトが true なので、値が無い場合も明示的に true の場合と
    // 同様に拒否しなければならない。
    for (const groups of [
      undefined,
      {},
      { '*': {} },
      { '*': { requireMention: true } },
    ]) {
      expect(
        validate({ groupAllPolicy: 'all', sessionScope: 'thread', groups }),
      ).toContain('Require Mention');
    }
  });

  // 【補足】ワイルドカード '*' ではなく個別グループ（'group-1'）で requireMention: false にした場合も
  // 受け入れることを確認する。
  it('accepts a per-group override, matching the GroupGate check', () => {
    // The runtime accepts any group with requireMention false, not only the
    // wildcard entry, so validation must not be stricter than the gate.
    // 日本語
    // 実行時はワイルドカードに限らず requireMention が false のグループが 1 つでもあれば動くので、
    // 検証がゲート（GroupGate）より厳しくなってはいけない。
    expect(
      validate({
        groupAllPolicy: 'all',
        sessionScope: 'thread',
        groups: {
          '*': { requireMention: true },
          'group-1': { requireMention: false },
        },
      }),
    ).toBeUndefined();
  });

  // 【補足】'keyword' ポリシーではキーワードが 1 つ以上必要（未指定・空配列はエラー）であることを確認する。
  it('requires keywords for the keyword policy', () => {
    expect(validate({ ...usable, groupAllPolicy: 'keyword' })).toContain(
      'keyword trigger',
    );
    expect(
      validate({ ...usable, groupAllPolicy: 'keyword', keywordTriggers: [] }),
    ).toContain('keyword trigger');
    expect(
      validate({
        ...usable,
        groupAllPolicy: 'keyword',
        keywordTriggers: ['hi'],
      }),
    ).toBeUndefined();
  });

  // 【補足】条件をすべて満たした usable 設定なら 'all' が通ることを確認する（正常系）。
  it('accepts the all policy once scope and group gate agree', () => {
    expect(validate({ ...usable, groupAllPolicy: 'all' })).toBeUndefined();
  });
});

// 【補足】QR ログイン機能（management.qrLogin）のテスト群。管理画面で「QR でバインド」を
// 押すと start(handlers, signal) が呼ばれ、内部で QQ コネクタの startQrConnect を起動する。
// コネクタからのコールバックを管理画面向けハンドラ（onQrCode / onExpired / onSuccess / onFailure）
// へ橋渡しする部分を検証する。
describe('QQ qrLogin capability', () => {
  // 【補足】各テストの前にモックの呼び出し履歴と戻り値をリセットし、既定では何もしない
  // 破棄関数（dispose）を返すようにしておく。
  beforeEach(() => {
    mockStartQrConnect.mockReset();
    mockStartQrConnect.mockReturnValue(() => {});
  });

  // 【補足】start() がコネクタの戻り値（停止用の dispose 関数）をそのまま返すこと、
  // コンソールへの QR 表示を無効化していること（サーバー上ではターミナル表示が無意味なため）、
  // 中断シグナル（AbortSignal）をコネクタへ渡していることを確認する。
  // AbortSignal は Java の Future.cancel に近い「処理を外から止める」ための仕組み。
  it('starts the connector without console output and returns its dispose', () => {
    const dispose = vi.fn();
    mockStartQrConnect.mockReturnValue(dispose);
    const controller = new AbortController();
    const handlers = {
      onQrCode: vi.fn(),
      onExpired: vi.fn(),
      onSuccess: vi.fn(),
      onFailure: vi.fn(),
    };

    expect(plugin.management!.qrLogin!.start(handlers, controller.signal)).toBe(
      dispose,
    );
    const [, options] = mockStartQrConnect.mock.calls[0]!;
    expect(options.displayQrCodeToConsole).toBe(false);
    expect(options.signal).toBe(controller.signal);
  });

  // 【補足】コネクタのコールバック（onQrDisplayed / onQrExpired / onSuccess）が、それぞれ
  // 管理画面用ハンドラへ転送されることを確認する。特に onSuccess では、コネクタの
  // appId（小文字 d）を設定項目キーの appID（大文字 D）へ変換していることが重要。
  it('maps connector credentials onto management field keys', () => {
    const handlers = {
      onQrCode: vi.fn(),
      onExpired: vi.fn(),
      onSuccess: vi.fn(),
      onFailure: vi.fn(),
    };
    plugin.management!.qrLogin!.start(handlers, new AbortController().signal);
    const [callbacks] = mockStartQrConnect.mock.calls[0]!;

    callbacks.onQrDisplayed('https://q.qq.com/connect?task_id=t');
    expect(handlers.onQrCode).toHaveBeenCalledWith(
      'https://q.qq.com/connect?task_id=t',
    );

    callbacks.onQrExpired();
    expect(handlers.onExpired).toHaveBeenCalledOnce();

    callbacks.onSuccess([{ appId: 'app-1', appSecret: 'secret-1' }]);
    // Keys must match the descriptor so the daemon can persist generically.
    // 日本語
    // デーモンが（チャネル種別を意識せず）汎用的に保存できるよう、キーは descriptor（fields）の定義と一致している必要がある。
    expect(handlers.onSuccess).toHaveBeenCalledWith({
      appID: 'app-1',
      appSecret: 'secret-1',
    });
    expect(field('appID')).toBeDefined();
    expect(field('appSecret')).toBeDefined();
  });

  // 【補足】コネクタが空の資格情報配列を返した場合は、空の値を保存せずに onFailure を呼ぶことを確認する。
  // 空の appID/appSecret を保存してしまうと、次回起動時に認証エラーで原因が分かりにくくなる。
  it('fails rather than persisting empty credentials', () => {
    const handlers = {
      onQrCode: vi.fn(),
      onExpired: vi.fn(),
      onSuccess: vi.fn(),
      onFailure: vi.fn(),
    };
    plugin.management!.qrLogin!.start(handlers, new AbortController().signal);
    const [callbacks] = mockStartQrConnect.mock.calls[0]!;

    callbacks.onSuccess([]);
    expect(handlers.onSuccess).not.toHaveBeenCalled();
    expect(handlers.onFailure).toHaveBeenCalledOnce();
  });
});
