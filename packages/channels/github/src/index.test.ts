// 【補足】このファイルの役割: GitHub チャネルプラグイン（./index.ts の `plugin`）の
// 管理用メタデータ（plugin.management）を検証するユニットテスト。
// - validateConfig: Web Shell の設定画面やデーモン起動時に、channels 設定の github エントリを
//   検証する関数。問題があればエラーメッセージ文字列、正常なら undefined を返す。
// - fields: 管理 UI（設定エディタ）が表示する各設定項目の記述子（種類・既定値・選択肢）。
// UI の選択肢と GithubAdapter.ts が公開する定数（PR_WATCH_EVENTS など）がずれないことも確認する。
import { describe, expect, it } from 'vitest';
import { PR_BINDING_ROLES } from '@qwen-code/channel-base';
import { plugin } from './index.js';
import {
  PR_NOTIFICATION_REASONS,
  PR_WATCH_EVENTS,
  REPO_FILTER_MODES,
} from './GithubAdapter.js';

// 【補足】最小構成（token だけ）に上書き値を混ぜて validateConfig を呼ぶヘルパー。
// `?.` はオプショナルチェーン（Java の null チェック付き呼び出しに相当）で、management や
// validateConfig が未定義なら undefined を返す。戻り値 undefined は「検証 OK」を意味する。
function validate(overrides: Record<string, unknown>): string | undefined {
  return plugin.management?.validateConfig?.({
    token: 'test-token',
    ...overrides,
  });
}

describe('github plugin validateConfig', () => {
  it('accepts a minimal token config', () => {
    expect(validate({})).toBeUndefined();
  });

  // 【補足】トークンが空でも useLocalGh: true（ローカルの gh CLI 認証を使う）なら許可されることを確認。
  it('requires a token or local gh authentication', () => {
    expect(validate({ token: '' })).toContain(
      'requires a token or local GitHub CLI authentication',
    );
    expect(validate({ token: '', useLocalGh: true })).toBeUndefined();
  });

  it('rejects a non-boolean deliverToBoundSessions', () => {
    expect(validate({ deliverToBoundSessions: 'yes' })).toContain(
      'deliverToBoundSessions must be a boolean',
    );
  });

  it('accepts the deprecated prWatchEvents surface without validating it', () => {
    // The daemon owns state transitions now. The keys are read as an alias
    // for one minor release, so a malformed value must not refuse the boot;
    // connect() warns once instead.
    //
    // 日本語
    // 状態遷移の管理は現在デーモン側が担っている。これらのキーは 1 マイナーリリースの間だけ
    // 別名（alias）として読まれるため、不正な値でも起動を拒否してはならない。
    // 代わりに connect() が一度だけ警告を出す。
    expect(
      validate({ deliverToBoundSessions: true, prWatchEvents: 'ci_failure' }),
    ).toBeUndefined();
    expect(
      validate({
        deliverToBoundSessions: true,
        prWatchEvents: ['ci_failure', 'pushed'],
      }),
    ).toBeUndefined();
    expect(validate({ prWatchEvents: ['ci_failure'] })).toBeUndefined();
  });

  // 【補足】廃止済みの設定項目（prWatchLimit / prWatchBudgetReserve）が管理 UI に再登場しないことを確認。
  it('no longer offers the removed watch-limit and reserve fields', () => {
    for (const key of ['prWatchLimit', 'prWatchBudgetReserve']) {
      expect(plugin.management?.fields.some((field) => field.key === key)).toBe(
        false,
      );
    }
  });

  // 【補足】requireBoundWatch は deliverToBoundSessions（バインド済みセッションへの配信）が
  // 有効なときだけ意味を持つため、依存関係が欠けていればエラーにする。
  it('rejects a non-boolean requireBoundWatch and its missing dependency', () => {
    expect(
      validate({ deliverToBoundSessions: true, requireBoundWatch: 'yes' }),
    ).toContain('requireBoundWatch must be a boolean');
    expect(validate({ requireBoundWatch: true })).toContain(
      'requireBoundWatch for channel github requires deliverToBoundSessions',
    );
    expect(
      validate({ deliverToBoundSessions: true, requireBoundWatch: true }),
    ).toBeUndefined();
  });

  it('describes requireBoundWatch as an opt-in boolean defaulting off', () => {
    const field = plugin.management?.fields.find(
      (candidate) => candidate.key === 'requireBoundWatch',
    );
    expect(field?.kind).toBe('boolean');
    expect(field?.default).toBe('false');
    expect(field?.description).toContain('watch');
  });

  // 【補足】大文字や前後の空白が混じっていても、監視イベント名として受け付けることを確認。
  it('accepts the full watch vocabulary, case-insensitively', () => {
    expect(
      validate({
        deliverToBoundSessions: true,
        prWatchEvents: [
          'CI_FAILURE',
          ' merge_conflict ',
          'head_change',
          'state_change',
        ],
      }),
    ).toBeUndefined();
  });

  it('accepts an empty watch list without delivery', () => {
    expect(validate({ prWatchEvents: [] })).toBeUndefined();
  });

  it('accepts the default-on prCommentWatch without bound delivery', () => {
    // The editor emits the descriptor default (true) even for channels that
    // never enable bound delivery; it is inert there, not a validation error.
    //
    // 日本語
    // 設定エディタは、バインド配信を一度も有効にしないチャネルでも記述子の既定値（true）を
    // 送ってくる。その場合は単に効果がないだけで、検証エラーにはしない。
    expect(validate({ prCommentWatch: true })).toBeUndefined();
    expect(validate({ prCommentWatch: false })).toBeUndefined();
    expect(
      validate({ deliverToBoundSessions: true, prCommentWatch: true }),
    ).toBeUndefined();
  });

  it('rejects a non-boolean prCommentWatch', () => {
    expect(validate({ prCommentWatch: 'yes' })).toContain(
      'prCommentWatch must be a boolean',
    );
  });

  it('defaults prCommentWatch to enabled in the management descriptor', () => {
    const field = plugin.management?.fields.find(
      (candidate) => candidate.key === 'prCommentWatch',
    );
    expect(field?.kind).toBe('boolean');
    expect(field?.default).toBe('true');
  });

  it('builds the prWatchEvents UI options from the adapter vocabulary (R2-18)', () => {
    const field = plugin.management?.fields.find(
      (candidate) => candidate.key === 'prWatchEvents',
    );
    // The UI option list must equal the exported constant the validator and
    // emit path use, so editing either literal alone goes red here.
    //
    // 日本語
    // UI の選択肢一覧は、バリデーターと送出処理が使うエクスポート定数と完全に一致しなければならない。
    // どちらか片方のリテラルだけを編集すると、ここでテストが失敗する。
    // 【補足】`[...PR_WATCH_EVENTS]` はスプレッド構文で、readonly 配列を通常の配列にコピーしている。
    expect(field?.options?.map((option) => option.value)).toEqual([
      ...PR_WATCH_EVENTS,
    ]);
  });

  it('builds the repoFilterMode UI options from the adapter vocabulary', () => {
    const field = plugin.management?.fields.find(
      (candidate) => candidate.key === 'repoFilterMode',
    );
    // The settings store's enum branch requires membership in this option
    // list, and the editor always submits the seeded value: dropping options
    // or a mode would reject every Web Shell save with no other test red.
    //
    // 日本語
    // 設定ストアの enum 分岐は、値がこの選択肢一覧に含まれていることを要求する。エディタは
    // 常に初期値を送信するので、選択肢やモードを落とすと Web Shell の保存がすべて拒否されるのに、
    // 他のテストは失敗しない（だからここで守る）。
    expect(field?.options?.map((option) => option.value)).toEqual([
      ...REPO_FILTER_MODES,
    ]);
    expect(field?.default).toBe('off');
  });

  // 【補足】boundSessionActions のキー候補の網羅性を検証する。
  // 1. 基本キー数 = フォールバック 1 個 + 監視イベント数 + 通知理由数。
  // 2. 全候補 = 基本キー × (ロールなし 1 + ロール数)。例: 'ci_failure' と 'review:ci_failure' など。
  // 3. 値は重複せず、group は 'any' の後にロール（review/verify/fix）の順で並ぶ。
  // 4. ロール付きキーの説明はロールなしキーの説明と同一（ロールの意味はグループ見出しで示す）。
  it('describes and groups every boundSessionActions key for management UIs', () => {
    const field = plugin.management?.fields.find(
      (candidate) => candidate.key === 'boundSessionActions',
    );
    const options = field?.options ?? [];
    const baseCount =
      1 + PR_WATCH_EVENTS.length + PR_NOTIFICATION_REASONS.length;
    expect(options).toHaveLength(baseCount * (1 + PR_BINDING_ROLES.length));
    expect(new Set(options.map((option) => option.value)).size).toBe(
      options.length,
    );
    expect([...new Set(options.map((option) => option.group))]).toEqual([
      'any',
      ...PR_BINDING_ROLES,
    ]);
    const byValue = new Map(options.map((option) => [option.value, option]));
    for (const option of options) {
      expect(option.description).toBeTruthy();
      // Role-qualified keys reuse their base event's description; the role's
      // meaning is carried by the picker group header instead.
      // （ロール修飾付きのキーは元イベントの説明を流用する。ロールの意味はピッカーのグループ見出しが表す。）
      const base = option.value.replace(/^(review|verify|fix):/, '');
      expect(option.description).toBe(byValue.get(base)?.description);
    }
  });
});
