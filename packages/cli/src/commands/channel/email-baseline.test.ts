import { afterEach, describe, expect, it, vi } from 'vitest';
import { getPlugin, supportedChannelCatalog } from './channel-registry.js';
import { parseChannelConfig } from './config-utils.js';

// 【補足】このファイルの役割: 組み込み Email チャネル（@qwen-code/channel-email、Issue #8281）の
// 基本動作をレジストリ経由で固定するテスト。モックを使わず実際のプラグインを読み込み、
//   - Web UI 向けカタログでの公開内容（秘密情報フィールド、アクセス制御の既定値、ラベル、TLS 既定値）
//   - config-utils.ts の parseChannelConfig() による環境変数参照（"$VAR"）の解決と既定値の補完
// を検証する。Email は DM 相当（1 対 1 のメール）だけを扱うので、既定のアクセス制御が allowlist になっている。

// 【補足】テスト用の最小限の Email 設定。パスワードは "$環境変数名" 形式で、parseChannelConfig が
// 実行時に環境変数の値へ置き換える（設定ファイルに秘密情報を直接書かないための仕組み）。
const config = {
  type: 'email',
  address: 'agent@example.com',
  imapHost: 'imap.example.com',
  imapUser: 'agent',
  imapPassword: '$EMAIL_IMAP_TEST',
  smtpHost: 'smtp.example.com',
  smtpUser: 'agent',
  smtpPassword: '$EMAIL_SMTP_TEST',
};

// 【補足】vi.stubEnv で差し替えた環境変数をテストごとに元へ戻す。
afterEach(() => vi.unstubAllEnvs());

describe('built-in Email channel #8281', () => {
  // 【補足】Email が管理可能としてカタログに載り、IMAP/SMTP のパスワードが secret 種別かつ環境変数参照可、
  // DM の既定ポリシーが allowlist（許可リストの送信者だけ）であることを検証する。
  it('offers Email in the catalog with managed secret and access fields', async () => {
    const entry = (await supportedChannelCatalog()).find(
      (channel) => channel.type === 'email',
    );
    expect(entry).toMatchObject({ manageable: true, displayName: 'Email' });
    for (const key of ['imapPassword', 'smtpPassword']) {
      expect(entry?.fields.find((field) => field.key === key)).toMatchObject({
        kind: 'secret',
        envResolvable: true,
      });
    }
    expect(
      entry?.fields.find((field) => field.key === 'privatePolicy')?.default,
    ).toBe('allowlist');
    expect(await getPlugin('email')).toBeDefined();
  });

  // 【補足】Email にはグループ会話がないが、カタログには共通の groupPolicy（既定 disabled）が補われることを検証する。
  it('injects the group policy the Web Shell treats as inert for Email', async () => {
    // The plugin does not declare groupPolicy, so the registry injects it.
    // The Web Shell's private-only handling and its fixtures are built on this
    // shape; pin it here at the producer rather than only in client fixtures.
    // プラグインが groupPolicy を宣言しないため、レジストリが補う。
    // Web Shell のプライベート専用処理とテストデータはこの形を前提にするので、クライアントのテストデータだけでなく、生成側でも確認する。
    const entry = (await supportedChannelCatalog()).find(
      (channel) => channel.type === 'email',
    );
    const plugin = await getPlugin('email');
    expect(
      plugin?.management?.fields.some((field) => field.key === 'groupPolicy'),
    ).toBe(false);
    expect(
      entry?.fields.find((field) => field.key === 'groupPolicy'),
    ).toMatchObject({ kind: 'enum', required: true, default: 'disabled' });
  });

  // 【補足】必須フィールドすべてに設定キーそのものでない人間向けのラベルがあること、
  // imapSecure / smtpSecure の既定値が 'true'（暗黙の TLS）であることを検証する。
  it('gives every required field a readable label and defaults implicit TLS on', async () => {
    const entry = (await supportedChannelCatalog()).find(
      (channel) => channel.type === 'email',
    );
    // The descriptor is public: a client without its own translation table
    // renders `label` directly, so a raw config key must never reach it.
    // Iterate the plugin's own required list (not a hand copy) and assert the
    // field exists, so dropping a required field cannot pass via undefined.
    // この記述子は公開用で、独自の対訳表がないクライアントは label を直接表示する。
    // 生の設定キーを表示しないよう、プラグイン自身が宣言する必須項目を列挙してフィールドの存在も検証する。
    // 転記した一覧の不備や値が undefined になることで見落とさないため。
    const plugin = await getPlugin('email');
    for (const key of plugin?.requiredConfigFields ?? []) {
      const field = entry?.fields.find((item) => item.key === key);
      expect(field).toBeDefined();
      expect(field?.label).not.toBe(key);
      expect(field?.label?.trim()).toBeTruthy();
    }
    expect(entry?.fields.find((field) => field.key === 'imapHost')?.label).toBe(
      'IMAP Host',
    );
    // The editor seeds an absent boolean from this default, so it is what
    // keeps a mailbox on implicit TLS instead of silently dropping to STARTTLS.
    // 未設定の真偽値にはエディターがこの既定値を入れる。
    // メールボックスの接続が何も知らせず STARTTLS に落ちることを防ぎ、暗黙の TLS を維持する。
    for (const key of ['imapSecure', 'smtpSecure']) {
      expect(entry?.fields.find((field) => field.key === key)).toMatchObject({
        kind: 'boolean',
        default: 'true',
      });
    }
  });

  // 【補足】parseChannelConfig が "$EMAIL_IMAP_TEST" などを環境変数の値へ解決すること、元の設定オブジェクトは
  // 書き換えないこと（入力を破壊しない）、sessionScope の既定が chat_thread（メールスレッド単位）であること、
  // 解析済み設定がプラグインの validateConfig を通過する（エラーなし = undefined）ことを検証する。
  it('resolves environment references without mutating settings and defaults to isolated threads', async () => {
    vi.stubEnv('EMAIL_IMAP_TEST', 'imap-fixture-secret');
    vi.stubEnv('EMAIL_SMTP_TEST', 'smtp-fixture-secret');
    const parsed = await parseChannelConfig('mail', config);
    expect(parsed).toMatchObject({
      imapPassword: 'imap-fixture-secret',
      smtpPassword: 'smtp-fixture-secret',
      sessionScope: 'chat_thread',
      privatePolicy: 'allowlist',
    });
    expect(config.imapPassword).toBe('$EMAIL_IMAP_TEST');
    expect(
      (await getPlugin('email'))?.management?.validateConfig?.(parsed),
    ).toBeUndefined();
  });
});
