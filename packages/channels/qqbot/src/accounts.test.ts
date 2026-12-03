// 【補足】このファイルの役割: packages/channels/qqbot/src/accounts.ts（QQ Bot の appId/appSecret を
// `~/.qwen/channels/<name>-credentials.json` に保存・読み込みするヘルパー）のユニットテスト。
// 実ファイルには触れず、node:fs をモックに差し替えて「どのパスに・どんな内容・どのパーミッションで」
// 書き込むか、壊れたファイルや欠けた項目をどう扱うかを検証する。
// 資格情報（credential）はシークレットなので、0o600（所有者のみ読み書き可）で保存されることも重要な検証点。
import { describe, it, expect, vi } from 'vitest';
import { join } from 'node:path';

// 【補足】vi.hoisted() で作ったモック関数は、ファイル先頭へ巻き上げ（hoist）られる vi.mock() の
// ファクトリ内からも参照できる。各テストで mockReturnValue() により戻り値を切り替える。
const { mockReadFileSync, mockWriteFileSync, mockExistsSync, mockMkdirSync } =
  vi.hoisted(() => ({
    mockReadFileSync: vi.fn(),
    mockWriteFileSync: vi.fn(),
    mockExistsSync: vi.fn(),
    mockMkdirSync: vi.fn(),
  }));

// 【補足】node:fs を同期 API 4 つだけのモックに置き換え、ディスク I/O を発生させない。
vi.mock('node:fs', () => ({
  readFileSync: mockReadFileSync,
  writeFileSync: mockWriteFileSync,
  existsSync: mockExistsSync,
  mkdirSync: mockMkdirSync,
}));

// 【補足】getGlobalQwenDir()（通常は ~/.qwen を返す）を固定パスにし、期待パスを決定的にする。
vi.mock('@qwen-code/channel-base', () => ({
  getGlobalQwenDir: () => '/tmp/test-qwen',
}));

// 【補足】モック登録後に動的 import（トップレベル await）でテスト対象を読み込む。
// こうすると accounts.ts 内の `import ... from 'node:fs'` が確実にモック版に解決される。
const { getCredsFilePath, loadCredentials, saveCredentials } = await import(
  './accounts.js'
);

// 【補足】資格情報ファイルのパス組み立てを検証する。保存先がずれると、QR ログインで得た資格情報を
// 次回起動時に見つけられず、毎回ログインし直しになる。join() を使うのは OS ごとの区切り文字差を吸収するため。
describe('getCredsFilePath', () => {
  it('returns path under channels dir with credentials suffix', () => {
    expect(getCredsFilePath('mybot')).toBe(
      join('/tmp/test-qwen', 'channels', 'mybot-credentials.json'),
    );
  });

  it('includes the safeName in the filename', () => {
    const path = getCredsFilePath('test_123');
    expect(path).toContain('test_123-credentials.json');
  });
});

// 【補足】読み込みの各分岐を検証する。loadCredentials() は例外を投げず、使えない場合はすべて null を返す契約。
// 呼び出し元（QQChannel.ts の fetchToken()）は null を見て QR コードログインにフォールバックするため、
// ファイル無し・項目欠け・JSON 破損のどれでも例外で起動が止まらないことが重要。
describe('loadCredentials', () => {
  it('returns null when file does not exist', () => {
    mockExistsSync.mockReturnValue(false);
    expect(loadCredentials('/path/to/creds.json')).toBeNull();
  });

  it('returns null when file is missing appId', () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(
      JSON.stringify({ appSecret: 'secret-only' }),
    );
    expect(loadCredentials('/path/to/creds.json')).toBeNull();
  });

  it('returns null when file is missing appSecret', () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(JSON.stringify({ appId: 'app-only' }));
    expect(loadCredentials('/path/to/creds.json')).toBeNull();
  });

  // 【補足】JSON.parse が例外を投げるケース。try/catch で握りつぶして null になることを確認する。
  it('returns null on parse error (corrupt file)', () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue('not-valid-json');
    expect(loadCredentials('/path/to/creds.json')).toBeNull();
  });

  it('returns credentials when both fields are present', () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(
      JSON.stringify({ appId: 'my-app', appSecret: 'my-secret' }),
    );
    expect(loadCredentials('/path/to/creds.json')).toEqual({
      appId: 'my-app',
      appSecret: 'my-secret',
    });
  });
});

// 【補足】保存処理を検証する。親ディレクトリを recursive で作成すること（初回でも失敗しない）と、
// mode 0o600 で書き込むこと（他ユーザーにシークレットを読まれない）を確認する。
// なお引数の credsFile とは別に、mkdir は getGlobalQwenDir()/channels 固定である点も実装どおりに検証している。
describe('saveCredentials', () => {
  it('creates dir and writes file with 0o600 permissions', () => {
    saveCredentials('/path/to/creds.json', 'app-id', 'app-secret');

    expect(mockMkdirSync).toHaveBeenCalledWith(
      join('/tmp/test-qwen', 'channels'),
      { recursive: true },
    );
    expect(mockWriteFileSync).toHaveBeenCalledWith(
      '/path/to/creds.json',
      JSON.stringify({ appId: 'app-id', appSecret: 'app-secret' }),
      { mode: 0o600 },
    );
  });
});
