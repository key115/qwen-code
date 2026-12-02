/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { plugin } from '@qwen-code/channel-github';
import { plugin as emailPlugin } from '@qwen-code/channel-email';
import type {
  DaemonChannelInstanceSnapshot,
  DaemonChannelTypeDescriptor,
} from '@qwen-code/sdk/daemon';
import {
  buildChannelUpsertRequest,
  createChannelEditorDraft,
  validateChannelEditorDraft,
} from './channel-editor-state';
import {
  isChannelPlatformAvailable,
  isPrivateOnlyChannelType,
} from './channel-platform';

// Parity between the editor's client mirror and the daemon authority. The
// descriptor is the plugin's own field list, so a lone change on either side
// (dependency dropped, second precondition added, vocabulary moved) fails
// this table instead of leaving both suites green. Test-only import: the
// plugin is a devDependency and never reaches the web-shell bundle.
// management is optional on ChannelPlugin by contract; narrow once so a
// hypothetical missing descriptor fails with a clear message instead of a
// module-load TypeError (and stays TS18048-clean if test files ever join the
// package typecheck).
//
// 日本語
// エディタ側のクライアント実装（ミラー）と、デーモン側の正式な検証（authority）が一致するかを確かめる。
// descriptor はプラグイン自身のフィールド一覧なので、どちらか一方だけの変更（依存関係の削除、
// 2 つ目の前提条件の追加、語彙の移動など）があると、両方のテストスイートが緑のまま見逃されるのではなく、
// この表のテストが失敗する。テスト専用の import: プラグインは devDependency であり、web-shell の
// バンドルには決して含まれない。
// ChannelPlugin の management は契約上オプショナル。一度ここで絞り込んでおくことで、仮に descriptor が
// 無い場合でも、モジュール読み込み時の TypeError ではなく分かりやすいメッセージで失敗する
// （また、将来テストファイルがパッケージの型チェック対象になっても TS18048 エラーが出ない）。
//
// 【補足】このファイルの役割: channel-editor-state.ts（Web シェルのチャネル編集フォームの状態・検証・
// 保存リクエスト生成）が、実際のチャネルプラグイン（packages/channels/github と packages/channels/email）
// の validateConfig と同じ判定をするかを、同じ入力を両方に通して突き合わせる「パリティ（一致性）テスト」。
// - クライアント側: createChannelEditorDraft → validateChannelEditorDraft（エラーコードを返す）
//   / buildChannelUpsertRequest（デーモンに送る config を作る）
// - デーモン側: plugin.management.validateConfig（エラーメッセージ文字列を返す。問題無ければ undefined）
// - 各テーブルの code はクライアントの期待エラーコード、daemon はデーモン側メッセージの期待正規表現。
// 【補足】TypeScript のナローイング: `if (!management) throw` の後では management が非 undefined 型として扱われる。
const management = plugin.management;
if (!management) {
  throw new Error('@qwen-code/channel-github declares no management metadata.');
}

// 【補足】本物の GitHub プラグインのフィールド定義から、デーモンが Web シェルに渡すのと同じ形の
// チャネル型記述子（descriptor）を組み立てる。
const descriptor: DaemonChannelTypeDescriptor = {
  type: 'github',
  displayName: 'GitHub',
  manageable: true,
  fields: management.fields,
};

// 【補足】非推奨の prWatchEvents に関するケース表。どの組み合わせでもクライアント・デーモンとも
// エラーにしない（デーモンは警告するだけ）ことを固定する。`as const` で各値をリテラル型として扱わせる
// （Java の定数配列と違い、型レベルでも値が固定される）。
const CASES = [
  {
    name: 'delivery off with a selection',
    events: ['ci_failure'],
    delivery: false,
    code: undefined,
    daemon: undefined,
  },
  {
    name: 'delivery on with a selection',
    events: ['ci_failure'],
    delivery: true,
    code: undefined,
    daemon: undefined,
  },
  {
    name: 'delivery off with an empty selection',
    events: [],
    delivery: false,
    code: undefined,
    daemon: undefined,
  },
  {
    name: 'delivery off with an unknown value',
    events: ['typo_event'],
    delivery: false,
    code: undefined,
    daemon: undefined,
  },
] as const;

// 【補足】it.each は表の各行でテストを 1 本ずつ生成する（'$name' は行の name で置換される）。
// 手順: (1) 保存済みインスタンスを想定した config を作る、(2) そこからエディタの下書き（draft）を作って
// クライアント検証、(3) 同じ config をデーモン側 validateConfig に通し、両者の結論を比べる。
describe('deprecated prWatchEvents parity (editor mirror vs daemon authority)', () => {
  it.each(CASES)('$name', ({ events, delivery, code, daemon }) => {
    const config = {
      type: 'github',
      useLocalGh: true,
      deliverToBoundSessions: delivery,
      prWatchEvents: [...events],
    };
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'parity',
      config,
      secrets: {},
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    const draft = createChannelEditorDraft(descriptor, instance);
    draft.name = 'parity';

    const clientCode = validateChannelEditorDraft(
      descriptor,
      draft,
      [],
      instance,
    )['prWatchEvents'];
    expect(clientCode).toBe(code);

    const daemonMessage = management.validateConfig?.(config);
    if (daemon) {
      expect(daemonMessage).toMatch(daemon);
    } else {
      expect(daemonMessage).toBeUndefined();
    }
  });
});

// 【補足】requireBoundWatch（バインド済みセッションのウォッチを必須にするゲート）のケース表。
// ゲートを有効にするなら deliverToBoundSessions も有効でなければならない、という依存ルールを検証する。
const REQUIRE_BOUND_WATCH_CASES = [
  {
    name: 'gate on with delivery off',
    gate: true,
    delivery: false,
    code: 'requiresBoundDeliveryForWatchGate',
    daemon: /requires deliverToBoundSessions/,
  },
  {
    name: 'gate on with delivery on',
    gate: true,
    delivery: true,
    code: undefined,
    daemon: undefined,
  },
  {
    name: 'gate off with delivery off',
    gate: false,
    delivery: false,
    code: undefined,
    daemon: undefined,
  },
] as const;

describe('requireBoundWatch rule parity (editor mirror vs daemon authority)', () => {
  it.each(REQUIRE_BOUND_WATCH_CASES)(
    '$name',
    ({ gate, delivery, code, daemon }) => {
      const config = {
        type: 'github',
        useLocalGh: true,
        deliverToBoundSessions: delivery,
        requireBoundWatch: gate,
      };
      const instance: DaemonChannelInstanceSnapshot = {
        name: 'parity',
        config,
        secrets: {},
        startsWithServe: false,
        runtime: { state: 'stopped' },
      };
      const draft = createChannelEditorDraft(descriptor, instance);
      draft.name = 'parity';

      const clientCode = validateChannelEditorDraft(
        descriptor,
        draft,
        [],
        instance,
      )['requireBoundWatch'];
      expect(clientCode).toBe(code);

      const daemonMessage = management.validateConfig?.(config);
      if (daemon) {
        expect(daemonMessage).toMatch(daemon);
      } else {
        expect(daemonMessage).toBeUndefined();
      }
    },
  );
});

// 【補足】リポジトリフィルタ（allowlist / blocklist / off）のケース表。有効なモードでは owner/repo 形式の
// エントリが 1 件以上必要で、off のときは古いリストが残っていても検証しない、というルールを突き合わせる。
const REPO_FILTER_CASES = [
  {
    name: 'active allowlist with an empty list',
    mode: 'allowlist',
    repos: [] as string[] | undefined,
    code: 'repoFilterRequired',
    daemon: /requires at least one owner\/repo entry/,
  },
  {
    name: 'active blocklist without a list',
    mode: 'blocklist',
    repos: undefined,
    code: 'repoFilterRequired',
    daemon: /must be an array of owner\/repo/,
  },
  {
    name: 'malformed entry',
    mode: 'blocklist',
    repos: ['not-a-repo'],
    code: 'invalidRepoId',
    daemon: /must be owner\/repo repository names/,
  },
  {
    name: 'valid allowlist',
    mode: 'allowlist',
    repos: ['octo/repo'],
    code: undefined,
    daemon: undefined,
  },
  {
    name: 'valid blocklist',
    mode: 'blocklist',
    repos: ['octo/repo'],
    code: undefined,
    daemon: undefined,
  },
  {
    name: 'off with a stale list',
    mode: 'off',
    repos: ['not-a-repo'],
    code: undefined,
    daemon: undefined,
  },
] as const;

describe('repository filter rule parity (editor mirror vs daemon authority)', () => {
  it.each(REPO_FILTER_CASES)('$name', ({ mode, repos, code, daemon }) => {
    const config: Record<string, unknown> = {
      type: 'github',
      useLocalGh: true,
      repoFilterMode: mode,
    };
    if (repos !== undefined) config['repoFilter'] = [...repos];
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'parity',
      config,
      secrets: {},
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    const draft = createChannelEditorDraft(descriptor, instance);
    draft.name = 'parity';

    const clientCode = validateChannelEditorDraft(
      descriptor,
      draft,
      [],
      instance,
    )['repoFilter'];
    expect(clientCode).toBe(code);

    const daemonMessage = management.validateConfig?.(config);
    if (daemon) {
      expect(daemonMessage).toMatch(daemon);
    } else {
      expect(daemonMessage).toBeUndefined();
    }
  });

  // 【補足】ユーザーが PR の URL を貼り付けても、エディタが owner/repo（小文字化）に正規化してから保存し、
  // その結果をデーモン側も受け入れることを検証する。
  it('shortens pasted URLs before the daemon authority sees them', () => {
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'parity',
      config: { type: 'github', useLocalGh: true },
      secrets: {},
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    const draft = createChannelEditorDraft(descriptor, instance);
    draft.name = 'parity';
    draft.values['repoFilterMode'] = 'blocklist';
    draft.values['repoFilter'] = 'https://github.com/Octo/Repo/pull/9';

    expect(validateChannelEditorDraft(descriptor, draft, [], instance)).toEqual(
      {},
    );
    const { config } = buildChannelUpsertRequest(
      descriptor,
      draft,
      'rev-1',
      instance,
    );
    expect(config['repoFilter']).toEqual(['octo/repo']);
    expect(management.validateConfig?.(config)).toBeUndefined();
  });

  // 【補足】GitHub Enterprise Server（GHES、baseUrl が独自ホスト）の URL を貼り付けた場合も、
  // 同様に owner/repo に正規化され、デーモン側も受け入れることを検証する。
  it('binds a GHES paste through the editor and the daemon authority', () => {
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'parity',
      config: {
        type: 'github',
        useLocalGh: true,
        baseUrl: 'https://ghe.example.com/api/v3',
      },
      secrets: {},
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    const draft = createChannelEditorDraft(descriptor, instance);
    draft.name = 'parity';
    draft.values['repoFilterMode'] = 'blocklist';
    draft.values['repoFilter'] = 'https://ghe.example.com/octo/repo';

    expect(validateChannelEditorDraft(descriptor, draft, [], instance)).toEqual(
      {},
    );
    const { config } = buildChannelUpsertRequest(
      descriptor,
      draft,
      'rev-1',
      instance,
    );
    expect(config['repoFilter']).toEqual(['octo/repo']);
    expect(management.validateConfig?.(config)).toBeUndefined();
  });
});

// 【補足】既定値が true の真偽値フィールド（prCommentWatch）が、UI で保存しても勝手に false に
// ならないこと、かつ明示的に保存された false は維持されることを検証する。
describe('default-on boolean fields survive a UI save', () => {
  const instanceWith = (
    config: Record<string, unknown>,
  ): DaemonChannelInstanceSnapshot => ({
    name: 'parity',
    config: { type: 'github', useLocalGh: true, ...config },
    secrets: {},
    startsWithServe: false,
    runtime: { state: 'stopped' },
  });

  it('seeds and saves prCommentWatch=true when the key is absent', () => {
    const instance = instanceWith({ deliverToBoundSessions: true });
    const draft = createChannelEditorDraft(descriptor, instance);
    draft.name = 'parity';
    expect(draft.values['prCommentWatch']).toBe(true);
    const { config } = buildChannelUpsertRequest(
      descriptor,
      draft,
      'rev-1',
      instance,
    );
    expect(config['prCommentWatch']).toBe(true);
  });

  it('keeps an explicitly stored prCommentWatch=false', () => {
    const instance = instanceWith({
      deliverToBoundSessions: true,
      prCommentWatch: false,
    });
    const draft = createChannelEditorDraft(descriptor, instance);
    draft.name = 'parity';
    expect(draft.values['prCommentWatch']).toBe(false);
    const { config } = buildChannelUpsertRequest(
      descriptor,
      draft,
      'rev-1',
      instance,
    );
    expect(config['prCommentWatch']).toBe(false);
  });
});

const emailManagement = emailPlugin.management;
if (!emailManagement) {
  throw new Error('@qwen-code/channel-email declares no management metadata.');
}

// it.each([]) would register no cases and report a green suite, so the sweep
// fails loudly instead of silently covering nothing.
// it.each([]) だとケースが 1 つも登録されずスイートが緑と報告されてしまうので、何も検証しないまま
// 黙って通るのではなく、ここで大きな音を立てて失敗させる。
const emailRequiredFields = emailPlugin.requiredConfigFields;
if (!emailRequiredFields?.length) {
  throw new Error(
    '@qwen-code/channel-email declares no required config fields.',
  );
}

const emailDescriptor: DaemonChannelTypeDescriptor = {
  type: 'email',
  displayName: 'Email',
  manageable: true,
  fields: emailManagement.fields,
};

// 【補足】Email チャネル（packages/channels/email）の本物のプラグイン定義と、エディタの投影
// （フォーム上の表現と保存リクエスト）が一致するかの検証群。Email は個人宛て（private）専用チャネル。
describe('Email parity (real plugin vs editor projection)', () => {
  // 【補足】必須項目をすべて埋めた新規 Email チャネルの下書きを作るヘルパー。
  // パスワードは secrets に「replace（置き換え）」操作として入れる（平文の値はデーモン側で保存される）。
  function emailDraft() {
    const draft = createChannelEditorDraft(emailDescriptor);
    draft.name = 'agent-mail';
    draft.values['address'] = 'agent@example.com';
    draft.values['imapHost'] = 'imap.example.com';
    draft.values['imapUser'] = 'agent@example.com';
    draft.values['smtpHost'] = 'smtp.example.com';
    draft.values['smtpUser'] = 'agent@example.com';
    draft.secrets['imapPassword'] = {
      operation: 'replace',
      value: 'imap-secret',
    };
    draft.secrets['smtpPassword'] = {
      operation: 'replace',
      value: 'smtp-secret',
    };
    return draft;
  }

  /**
   * The store applies secret updates into the config and only then validates,
   * so the authority must see the resolved secrets rather than the wire shape
   * the editor submits.
   *
   * 日本語
   * ストア（デーモン側の保存処理）はシークレットの更新を config に適用してから検証するので、
   * authority（validateConfig）にはエディタが送る通信上の形ではなく、解決済みのシークレットを見せる必要がある。
   */
  function resolveSecrets(
    config: Record<string, unknown>,
  ): Record<string, unknown> {
    return {
      ...config,
      imapPassword: 'imap-secret',
      smtpPassword: 'smtp-secret',
    };
  }

  // 【補足】本物の Email プラグインが Web シェルで管理可能なプラットフォームとして認識され、
  // かつ private 専用（グループ設定を持たない）として扱われることを検証する。
  it('admits the real plugin as a private-only manageable platform', () => {
    expect(isChannelPlatformAvailable(emailDescriptor)).toBe(true);
    expect(isPrivateOnlyChannelType(emailDescriptor.type)).toBe(true);
  });

  it('declares the private policy the editor takes, and no group policy', () => {
    const policy = emailManagement.fields.find(
      (field) => field.key === 'privatePolicy',
    );
    expect(policy?.kind).toBe('enum');
    expect(policy?.default).toBe('allowlist');
    expect(policy?.options?.map((option) => option.value)).toEqual([
      'disabled',
      'allowlist',
      'open',
    ]);
    // The registry injects `groupPolicy` precisely because the plugin does not
    // declare it. If that ever changes, the private-only handling needs a look.
    // レジストリが `groupPolicy` を注入するのは、まさにプラグインがそれを宣言していないから。
    // もしそれが変わったら、private 専用の扱いを見直す必要がある。
    expect(
      emailManagement.fields.some((field) => field.key === 'groupPolicy'),
    ).toBe(false);
  });

  // 【補足】正しく埋めた下書きはクライアント検証を通り、生成された config をプラグイン側も受け入れること。
  it('builds a configuration the plugin authority accepts', () => {
    const draft = emailDraft();
    expect(validateChannelEditorDraft(emailDescriptor, draft, [])).toEqual({});

    const { config } = buildChannelUpsertRequest(
      emailDescriptor,
      draft,
      'rev-1',
    );
    expect(
      emailManagement.validateConfig?.(resolveSecrets(config)),
    ).toBeUndefined();
  });

  it('seeds implicit TLS from the descriptor default and saves it unchanged', () => {
    // assignField() writes an explicit boolean, so a draft seeded false would
    // persist imapSecure:false and drop the mailbox to STARTTLS on 143/587.
    // The plugin really declares these defaults, so this is a live pin.
    // assignField() は明示的な真偽値を書き込むので、下書きが false で初期化されると imapSecure:false が
    // 保存され、メールボックスが 143/587 番ポートの STARTTLS に落ちてしまう。プラグインは実際にこれらの
    // 既定値を宣言しているので、これは本物の定義に対する固定（ピン留め）になっている。
    // 【補足】implicit TLS（993/465 番ポートで最初から TLS 接続）が既定であることの検証。
    const draft = emailDraft();
    expect(draft.values['imapSecure']).toBe(true);
    expect(draft.values['smtpSecure']).toBe(true);

    const { config } = buildChannelUpsertRequest(
      emailDescriptor,
      draft,
      'rev-1',
    );
    expect(config['imapSecure']).toBe(true);
    expect(config['smtpSecure']).toBe(true);
    expect(
      emailManagement.validateConfig?.(resolveSecrets(config)),
    ).toBeUndefined();
  });

  it('does not flip implicit TLS off when editing an unrelated field', () => {
    // A channel configured through settings.json omits the switches and runs
    // on the documented 993/465 defaults; opening it must not rewrite them.
    // settings.json で設定されたチャネルはこれらのスイッチを省略し、ドキュメント記載の 993/465 の既定値で
    // 動いている。エディタで開いただけでそれを書き換えてはならない。
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'agent-mail',
      config: {
        type: 'email',
        address: 'agent@example.com',
        imapHost: 'imap.example.com',
        imapUser: 'agent@example.com',
        smtpHost: 'smtp.example.com',
        smtpUser: 'agent@example.com',
        privatePolicy: 'allowlist',
      },
      secrets: {
        imapPassword: { present: true, source: 'environment' },
        smtpPassword: { present: true, source: 'environment' },
      },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    const draft = createChannelEditorDraft(emailDescriptor, instance);
    draft.values['address'] = 'renamed@example.com';

    const { config } = buildChannelUpsertRequest(
      emailDescriptor,
      draft,
      'rev-2',
      instance,
    );
    expect(config['imapSecure']).toBe(true);
    expect(config['smtpSecure']).toBe(true);
    expect(config['address']).toBe('renamed@example.com');
  });

  it('keeps an explicitly stored STARTTLS choice on an unrelated save', () => {
    // The default-seeding must not override a deliberate false: a mailbox
    // configured for STARTTLS (143/587) stays that way after an unrelated edit.
    // 既定値による初期化が意図的な false を上書きしてはならない: STARTTLS（143/587）で設定された
    // メールボックスは、無関係な編集の後もそのままでなければならない。
    const instance: DaemonChannelInstanceSnapshot = {
      name: 'agent-mail',
      config: {
        type: 'email',
        address: 'agent@example.com',
        imapHost: 'imap.example.com',
        imapUser: 'agent@example.com',
        smtpHost: 'smtp.example.com',
        smtpUser: 'agent@example.com',
        privatePolicy: 'allowlist',
        imapSecure: false,
        smtpSecure: false,
      },
      secrets: {
        imapPassword: { present: true, source: 'environment' },
        smtpPassword: { present: true, source: 'environment' },
      },
      startsWithServe: false,
      runtime: { state: 'stopped' },
    };
    const draft = createChannelEditorDraft(emailDescriptor, instance);
    expect(draft.values['imapSecure']).toBe(false);
    expect(draft.values['smtpSecure']).toBe(false);
    draft.values['folder'] = 'Archive';

    const { config } = buildChannelUpsertRequest(
      emailDescriptor,
      draft,
      'rev-3',
      instance,
    );
    expect(config['imapSecure']).toBe(false);
    expect(config['smtpSecure']).toBe(false);
    expect(config['folder']).toBe('Archive');
  });

  it('declares upper bounds the editor enforces inline', () => {
    // The runtime (email config.ts) rejects above these maxima; without a
    // declared `maximum` the editor let them through and the save failed with
    // only a banner. The literals pin the descriptor against the runtime so
    // the two cannot drift apart.
    // ランタイム（email の config.ts）はこれらの最大値を超える値を拒否する。descriptor に `maximum` が
    // 宣言されていないとエディタは値を通してしまい、保存がバナー表示だけで失敗していた。ここのリテラル値が
    // descriptor をランタイムに固定するので、両者がずれることはない。
    // 【補足】各キーについて、最大値 +1 は 'outOfRange' エラー、最大値ちょうどはエラー無し、を確かめる境界値テスト。
    const expected: Record<string, number> = {
      imapPort: 65535,
      smtpPort: 65535,
      pollInterval: 86_400_000,
      maxMessageBytes: 52_428_800,
      maxAttachmentBytes: 52_428_800,
      maxTextLength: 100_000,
    };
    for (const [key, max] of Object.entries(expected)) {
      const field = emailManagement.fields.find((f) => f.key === key);
      // `maximum` lives only on the number variant of the descriptor union;
      // narrow by kind so the bound is read from the right shape (and a field
      // that stops being numeric fails here rather than silently skipping).
      // `maximum` は descriptor のユニオン型のうち number 型の variant にしか存在しない。kind で絞り込んで
      // 正しい形から上限を読む（数値でなくなったフィールドは黙ってスキップされず、ここで失敗する）。
      expect(field?.kind).toBe('number');
      expect(field?.kind === 'number' ? field.maximum : undefined).toBe(max);

      const over = emailDraft();
      over.values[key] = String(max + 1);
      expect(validateChannelEditorDraft(emailDescriptor, over, [])[key]).toBe(
        'outOfRange',
      );

      const at = emailDraft();
      at.values[key] = String(max);
      expect(
        validateChannelEditorDraft(emailDescriptor, at, [])[key],
      ).toBeUndefined();
    }
  });

  // 【補足】プラグインが宣言する必須フィールド（requiredConfigFields）を 1 つずつ空にし、クライアントは
  // 'required' エラーを、デーモン側も Email を含むエラーメッセージを返すこと（両者が一致すること）を検証する。
  // '%s' は各ケースのキー名で置換される。
  it.each(emailRequiredFields)(
    'agrees with the authority when %s is missing',
    (key) => {
      const draft = emailDraft();
      if (key === 'imapPassword' || key === 'smtpPassword') {
        draft.secrets[key] = { operation: 'replace', value: '' };
      } else {
        draft.values[key] = '';
      }

      expect(validateChannelEditorDraft(emailDescriptor, draft, [])[key]).toBe(
        'required',
      );

      const { config } = buildChannelUpsertRequest(
        emailDescriptor,
        draft,
        'rev-1',
      );
      const resolved = resolveSecrets(config);
      // The secret itself is what went missing, so do not restore it here.
      // 欠けているのはシークレットそのものなので、ここで復元してはならない。
      if (key === 'imapPassword' || key === 'smtpPassword') {
        delete resolved[key];
      }
      expect(emailManagement.validateConfig?.(resolved)).toMatch(/Email/);
    },
  );

  // 【補足】エディタの選択肢に無い privatePolicy 'pairing' が送られた場合、デーモン側が拒否することを検証する
  // （エディタの選択肢 disabled/allowlist/open は上のテストで固定済み）。
  it('lets the authority reject a pairing policy the editor cannot offer', () => {
    const draft = emailDraft();
    draft.values['privatePolicy'] = 'pairing';

    const { config } = buildChannelUpsertRequest(
      emailDescriptor,
      draft,
      'rev-1',
    );
    expect(emailManagement.validateConfig?.(resolveSecrets(config))).toMatch(
      /pairing/,
    );
  });
});
