// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: OpenTUI 版 UI の拡張機能（extension）インストール処理フック
// useExtensionAcquisition（./ExtensionAcquisition.tsx）と、ダイアログ共通のリスト選択フック
// useDialogSelect（./dialogs-shared.tsx）の単体テスト。
// useExtensionAcquisition は「インストール元の解析 → マーケットプレイスなら plugin 選択 →
// 同意（consent）確認 → 必須設定値の入力 → installExtension → スコープ保存 → 再読み込み」を
// 1 回の操作として管理し、各確認を permission（画面に出す問い合わせ）として公開する。
// テストでは ExtensionManager をモックにし、permission に resolve/cancel で答えることで
// ユーザー操作を再現する。重視しているのは「古い操作の遅れた応答が新しい操作を壊さない」
// 「アンマウントや所有者（owner）の差し替えで AbortSignal を中断する」といった並行性の安全性。
// 先頭の `// @vitest-environment jsdom` は、このファイルだけブラウザ風 DOM 環境で実行する指定
// （React フックを renderHook で動かすため）。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { EventEmitter } from 'node:events';
import type { KeyEvent } from '@opentui/core';
import {
  cleanup,
  renderHook,
  act as subscriptionAct,
} from '@testing-library/react';
import { catalogDeferred as deferred } from '../../test-utils/opentui-catalog.js';
import type { ExtensionManager } from '@qwen-code/qwen-code-core/extension/extensionManager.js';

// 【補足】@opentui/core（ネイティブ部分を含む端末描画ライブラリ）はテスト用の最小実装に差し替える。
// native.keyHandler はキー入力イベントを流す EventEmitter で、テストから任意に差し込む。
// useKeyboard モックは keyHandler の 'keypress' を購読し、常に最新のハンドラーを呼ぶ
// （useRef に毎回最新を入れることで、再購読せずにコールバックだけ更新する）。
vi.mock(
  '@opentui/core',
  async () =>
    (await import('../../test-utils/opentui-catalog.js')).catalogNativeCore,
);
const native = vi.hoisted(() => ({ keyHandler: null as EventEmitter | null }));
vi.mock('@opentui/react', async () => {
  const { useEffect, useRef } = await import('react');
  return {
    useAppContext: () => ({ keyHandler: native.keyHandler }),
    useKeyboard: (handler: (key: KeyEvent) => void) => {
      const latest = useRef(handler);
      latest.current = handler;
      useEffect(() => {
        const emitter = native.keyHandler;
        const subscribed = (key: KeyEvent) => latest.current(key);
        emitter?.on('keypress', subscribed);
        return () => {
          emitter?.off('keypress', subscribed);
        };
      }, []);
    },
  };
});

// 【補足】JSX ランタイムは何も描画しない（null を返す）モックにする。ここでは描画結果ではなく
// フックの状態と副作用だけを検証するため。テーマ（色定義）も空にする。
vi.mock('@opentui/react/jsx-runtime', () => ({
  jsx: () => null,
  jsxs: () => null,
}));
vi.mock('@opentui/react/jsx-dev-runtime', () => ({ jsxDEV: () => null }));
vi.mock('./theme.js', () => ({ C: {}, SYNTAX: {} }));

import {
  useExtensionAcquisition,
  type ExtensionCatalogContext,
} from './ExtensionAcquisition.js';

// 【補足】テストで使う型と固定データ。Awaited<ReturnType<...>> は「関数の戻り値の Promise を
// 解いた中身の型」を取り出す TypeScript の型演算（Java にはない、型からの型の導出）。
// Outcome は install() の結果を成功/失敗どちらも値として受け取るためのユニオン型。
type Metadata = Awaited<ReturnType<ExtensionManager['parseInstallSource']>>;
type Extension = Awaited<ReturnType<ExtensionManager['installExtension']>>;
type Acquisition = ReturnType<typeof useExtensionAcquisition>;
type Outcome =
  | { ok: true; status: Awaited<ReturnType<Acquisition['install']>> }
  | { ok: false; error: unknown };
const extension = { name: 'owned' } as Extension;
const setting = {
  name: 'Owned token',
  description: 'Required owned token',
  envVar: 'OWNED_TOKEN',
};
const consent = {
  originSource: 'QwenCode' as const,
  extensionConfig: {
    name: 'owned',
    version: '1.0.0',
    mcpServers: { owned: { command: 'owned-command' } },
  },
};
function metadata(): Metadata {
  return { source: '/owned/marketplace', type: 'local' };
}
// 【補足】複数プラグインを含むマーケットプレイスのメタデータ。plugin 選択（choice）の問い合わせを発生させる。
function marketplaceMetadata(): Metadata {
  return {
    ...metadata(),
    marketplaceConfig: {
      name: 'owned-market',
      owner: { name: 'Owned', email: 'owned@example.invalid' },
      plugins: [
        { name: 'first', version: '1.0.0', source: './first' },
        { name: 'chosen', version: '1.0.0', source: './chosen' },
      ],
    },
  };
}

// 【補足】テストの土台: ExtensionManager のモックとカタログ文脈（cwd、再読み込み等）を用意し、
// renderHook でフックを起動する。owner（context）を props にして、後で rerender で差し替えられるようにする。
function fixture(initial = metadata()) {
  const methods = {
    parseInstallSource: vi
      .fn<ExtensionManager['parseInstallSource']>()
      .mockResolvedValue(initial),
    installExtension: vi
      .fn<ExtensionManager['installExtension']>()
      .mockResolvedValue(extension),
    setExtensionScope: vi.fn<ExtensionManager['setExtensionScope']>(),
    // These global callbacks must remain untouched by the hook.
    // 日本語: これらのグローバルなコールバックはフックから触られてはならない
    // （フックは操作ごとのローカルな問い合わせ手段を使うため）。
    requestConsent: vi.fn(),
    requestChoicePlugin: vi.fn(),
    requestSetting: vi.fn(),
  };
  const context: ExtensionCatalogContext = {
    manager: methods as unknown as ExtensionManager,
    cwd: '/owned/workspace',
    isCurrent: () => true,
    reload: vi.fn(async () => {}),
    onChanged: vi.fn(),
    onStatus: vi.fn(),
  };
  const hook = renderHook(({ owner }) => useExtensionAcquisition(owner), {
    initialProps: { owner: context },
  });
  return { methods, context, hook };
}
// 【補足】installExtension のモック実装を、同意確認・設定入力（またはその両方）を
// フックから渡された問い合わせ関数で要求するように差し替える。received は入力された設定値を受け取る。
function requestPermissions(
  f: ReturnType<typeof fixture>,
  kind: 'consent' | 'setting' | 'both',
  received?: (value: string) => unknown,
) {
  f.methods.installExtension.mockImplementation(
    async (_metadata, askConsent, askSetting) => {
      if (kind !== 'setting') await askConsent!(consent);
      if (kind !== 'consent') {
        const value = await askSetting!(setting);
        received?.(value);
      }
      return extension;
    },
  );
}
// 【補足】画面に出ている問い合わせ（permission）にユーザーが答えたことを再現する。
// act() で囲むのは、状態更新を React に反映させてから次の検証に進むため。
async function answer<T>(request: { resolve: (value: T) => void }, value: T) {
  await act(async () => {
    request.resolve(value);
  });
}

// 【補足】install() を開始するが完了は待たない（途中で問い合わせに答えるため）。
// 成功/失敗を Outcome に変換しておき、未処理の Promise 拒否（unhandled rejection）を防ぐ。
async function begin(
  hook: { result: { current: Acquisition } },
  scope: 'user' | 'project' = 'user',
  remember = false,
) {
  let outcome!: Promise<Outcome>;
  await act(async () => {
    outcome = hook.result.current.install('./owned', scope, remember).then(
      (status) => ({ ok: true as const, status }),
      (error: unknown) => ({ ok: false as const, error }),
    );
  });
  return { outcome };
}
// 【補足】開始済みの操作の完了を待って結果を返す。
async function finish(run: { outcome: Promise<Outcome> }) {
  let outcome!: Outcome;
  await act(async () => {
    outcome = await run.outcome;
  });
  return outcome;
}
// 【補足】現在表示中の permission が指定の種類（choice/consent/setting）であることを確かめて返す。
// Extract<Union, {kind: K}> はユニオン型から kind が K の型だけを取り出す型演算。
function permission<K extends NonNullable<Acquisition['permission']>['kind']>(
  hook: { result: { current: Acquisition } },
  kind: K,
): Extract<NonNullable<Acquisition['permission']>, { kind: K }> {
  const shown = hook.result.current.permission;
  if (!shown || shown.kind !== kind)
    throw new Error(`Expected ${kind} permission`);
  return shown as Extract<NonNullable<Acquisition['permission']>, { kind: K }>;
}
// 【補足】操作が完了し、保留中フラグも問い合わせも残っていないことを確認する。
function expectSettled(hook: { result: { current: Acquisition } }) {
  expect(hook.result.current).toMatchObject({
    pending: false,
    permission: null,
  });
}

// 【補足】操作がキャンセル（指定メッセージの Error で失敗）されたことを確認する。
function expectCancelled(outcome: Outcome, text: string) {
  expect(outcome.ok).toBe(false);
  if (!outcome.ok) expect(outcome.error).toEqual(new Error(text));
}
afterEach(cleanup);

describe('useExtensionAcquisition', () => {
  // 【補足】正常系の総合テスト: 取り込み時点の cwd で解析し、既定でない一意の plugin を選び、
  // 同意・設定値を操作ローカルの問い合わせで受け取り、workspace スコープでインストールし、
  // remember=true なのでスコープを保存して再読み込みする。グローバルな requestXxx は使わない。
  it('parses the captured cwd, selects the nondefault unique plugin and uses operation-local permissions', async () => {
    const f = fixture(marketplaceMetadata());
    const receivedSettings: string[] = [];
    requestPermissions(f, 'both', (value) => receivedSettings.push(value));
    const run = await begin(f.hook, 'project', true);
    expect(f.methods.parseInstallSource).toHaveBeenCalledExactlyOnceWith(
      './owned',
      '/owned/workspace',
    );
    expect(f.methods.installExtension).not.toHaveBeenCalled();
    expect(f.hook.result.current.pending).toBe(true);
    await answer(permission(f.hook, 'choice'), 'chosen');
    const request = permission(f.hook, 'consent');
    expect(request.text).toContain('owned-command');
    await answer(request, true);
    await answer(permission(f.hook, 'setting'), 'actual-setting-value');
    expect(await finish(run)).toEqual({
      ok: true,
      status: { type: 'success', text: 'Installed extension "owned".' },
    });
    const args = f.methods.installExtension.mock.calls[0];
    expect(args[0]).toEqual({ ...marketplaceMetadata(), pluginName: 'chosen' });
    expect(args[3]).toBe('/owned/workspace');
    expect(args[4]).toBeUndefined();
    expect(args[5]).toEqual({
      scope: 'workspace',
      workspacePath: '/owned/workspace',
    });
    expect(args[6]).toBeInstanceOf(AbortSignal);
    expect(receivedSettings).toEqual(['actual-setting-value']);
    expect(f.methods.setExtensionScope).toHaveBeenCalledExactlyOnceWith(
      'owned',
      'project',
    );
    expect(f.context.reload).toHaveBeenCalledTimes(1);
    expectSettled(f.hook);
    expect(f.methods.requestConsent).not.toHaveBeenCalled();
    expect(f.methods.requestChoicePlugin).not.toHaveBeenCalled();
    expect(f.methods.requestSetting).not.toHaveBeenCalled();
  });

  // 【補足】Sources タブからの user スコープ・remember=false では、スコープ設定を保存しない
  // （Discover タブ側のスコープ設定を変えない）ことを検証。
  it('activates Sources in user scope without changing the Discover scope preference', async () => {
    const f = fixture();
    const run = await begin(f.hook, 'user', false);
    expect((await finish(run)).ok).toBe(true);
    expect(f.methods.installExtension.mock.calls[0][5]).toEqual({
      scope: 'user',
    });
    expect(f.methods.setExtensionScope).not.toHaveBeenCalled();
    expect(f.context.reload).toHaveBeenCalledTimes(1);
  });

  // 【補足】操作ごとに同意・設定を毎回改めて問い合わせ、問い合わせ ID と AbortSignal が
  // 操作ごとに別物で、完了時にはその操作の signal が中断済みになることを検証。
  it('requests consent and settings afresh for each operation with distinct owned signals', async () => {
    const f = fixture();
    const values: string[] = [];
    requestPermissions(f, 'both', (value) => values.push(value));
    const ids: number[] = [];
    const signals: AbortSignal[] = [];
    for (const value of ['first-token', 'second-token']) {
      const run = await begin(f.hook);
      const question = permission(f.hook, 'consent');
      ids.push(question.id);
      const args = f.methods.installExtension.mock.calls.at(-1)!;
      signals.push(args[6]!);
      expect(args[6]!.aborted).toBe(false);
      await answer(question, true);
      await answer(permission(f.hook, 'setting'), value);
      expect((await finish(run)).ok).toBe(true);
      expect(args[6]!.aborted).toBe(true);
    }
    expect(values).toEqual(['first-token', 'second-token']);
    expect(signals[0]).not.toBe(signals[1]);
    expect(ids[0]).not.toBe(ids[1]);
    expect(f.methods.installExtension).toHaveBeenCalledTimes(2);
    expect(f.context.reload).toHaveBeenCalledTimes(2);
  });

  // 【補足】plugin 選択をキャンセルしたら installExtension を呼ばずに終わることを検証。
  it('cancels actual choice before invoking install', async () => {
    const f = fixture(marketplaceMetadata());
    const run = await begin(f.hook);
    await act(async () => {
      permission(f.hook, 'choice').cancel();
    });
    expectCancelled(await finish(run), 'Plugin selection cancelled.');
    expect(f.methods.installExtension).not.toHaveBeenCalled();
    expect(f.context.reload).not.toHaveBeenCalled();
    expectSettled(f.hook);
  });

  // 【補足】選んだ plugin 名が存在しない／重複している場合は、曖昧なままインストールせず拒否することを検証。
  it.each(['absent', 'duplicate'] as const)(
    'rejects a %s choice instead of installing an ambiguous plugin',
    async (kind) => {
      const input = marketplaceMetadata();
      if (kind === 'duplicate')
        input.marketplaceConfig!.plugins.push({
          name: 'chosen',
          version: '1.0.0',
          source: './another',
        });
      const f = fixture(input);
      const run = await begin(f.hook);
      await answer(
        permission(f.hook, 'choice'),
        kind === 'absent' ? 'not-present' : 'chosen',
      );
      expectCancelled(
        await finish(run),
        'Select a unique plugin from the marketplace.',
      );
      expect(f.methods.installExtension).not.toHaveBeenCalled();
    },
  );

  // 【補足】同意を拒否したら、設定値の入力も、スコープ保存も、再読み込みもしないことを検証。
  it('denies real consent without requesting a setting, remembering scope or reloading', async () => {
    const f = fixture();
    const settingsRead = vi.fn();
    requestPermissions(f, 'both', settingsRead);
    const run = await begin(f.hook, 'project', true);
    await answer(permission(f.hook, 'consent'), false);
    expectCancelled(await finish(run), 'Installation cancelled for "owned".');
    expect(settingsRead).not.toHaveBeenCalled();
    expect(f.methods.setExtensionScope).not.toHaveBeenCalled();
    expect(f.context.reload).not.toHaveBeenCalled();
    expect(f.hook.result.current.permission).toBeNull();
  });

  // 【補足】設定入力をキャンセルした後、古い問い合わせの遅れた resolve/cancel が
  // 次の操作の問い合わせを消したり答えたりしないこと、二重 resolve も 1 回分しか効かないことを検証。
  it('cancels a setting and ignores a late resolver from that request', async () => {
    const f = fixture();
    requestPermissions(f, 'setting');
    const first = await begin(f.hook);
    const old = permission(f.hook, 'setting');
    await act(async () => {
      old.cancel();
    });
    expectCancelled(await finish(first), 'Setting input cancelled');
    const second = await begin(f.hook);
    const current = permission(f.hook, 'setting');
    expect(current.id).not.toBe(old.id);
    await act(async () => {
      old.resolve('stale');
      old.cancel();
    });
    expect(f.hook.result.current.permission).toBe(current);
    expect(f.hook.result.current.pending).toBe(true);
    await act(async () => {
      current.resolve('fresh');
      current.resolve('duplicate');
    });
    expect((await finish(second)).ok).toBe(true);
    expect(f.methods.installExtension).toHaveBeenCalledTimes(2);
    expect(f.context.reload).toHaveBeenCalledTimes(1);
  });

  // 【補足】同じ owner の値で親が再描画しても（オブジェクトが別でも）、表示中の問い合わせと
  // 進行中の操作が維持されることを検証。
  it('retains the permission and pending operation on same-owner parent re-render', async () => {
    const f = fixture();
    requestPermissions(f, 'consent');
    const run = await begin(f.hook);
    const shown = permission(f.hook, 'consent');
    f.hook.rerender({ owner: { ...f.context } });
    expect(f.hook.result.current.permission).toBe(shown);
    expect(f.hook.result.current.pending).toBe(true);
    await answer(shown, true);
    expect((await finish(run)).ok).toBe(true);
    expect(f.methods.installExtension).toHaveBeenCalledTimes(1);
  });

  // 【補足】owner が別物に差し替わったら旧操作を中断（AbortSignal を abort）し、
  // 旧問い合わせの遅れた応答が後継の操作をクリアしないことを検証。
  it('aborts the replaced owner and prevents its old resolver from clearing the successor', async () => {
    const f = fixture();
    requestPermissions(f, 'consent');
    const first = await begin(f.hook);
    const old = permission(f.hook, 'consent');
    const oldSignal = f.methods.installExtension.mock.calls[0][6]!;
    const successor = { ...f.context, isCurrent: () => true };
    f.hook.rerender({ owner: successor });
    expectCancelled(await finish(first), 'Extension installation cancelled.');
    expect(oldSignal.aborted).toBe(true);
    const second = await begin(f.hook);
    const current = permission(f.hook, 'consent');
    await act(async () => {
      old.resolve(true);
      old.resolve(false);
    });
    expect(f.hook.result.current.permission).toBe(current);
    expect(f.hook.result.current.pending).toBe(true);
    await answer(current, true);
    expect((await finish(second)).ok).toBe(true);
    expect(f.context.reload).toHaveBeenCalledTimes(1);
    expect(f.methods.installExtension).toHaveBeenCalledTimes(2);
  });

  // 【補足】解析（parseInstallSource）待ちの間に owner が替わったら、解析完了後も
  // インストールに進まずキャンセル扱いにすることを検証。deferred() は外から resolve できる Promise。
  it('rejects an in-flight parse after owner replacement without installing it', async () => {
    const f = fixture();
    const parsed = deferred<Metadata>();
    f.methods.parseInstallSource.mockImplementationOnce(() => parsed.promise);
    const run = await begin(f.hook);
    f.hook.rerender({ owner: { ...f.context, cwd: '/owned/successor' } });
    await act(async () => {
      parsed.resolve(metadata());
    });
    expectCancelled(await finish(run), 'Extension installation cancelled.');
    expect(f.methods.installExtension).not.toHaveBeenCalled();
    expect(f.context.reload).not.toHaveBeenCalled();
  });

  // 【補足】設定入力待ちのままアンマウントされたら signal を中断し、その後の遅れた応答は無視して
  // 結果を 1 回だけ確定させることを検証。
  it('aborts a waiting setting on unmount and settles it only once', async () => {
    const f = fixture();
    const received = vi.fn();
    requestPermissions(f, 'setting', received);
    const run = await begin(f.hook);
    const old = permission(f.hook, 'setting');
    const signal = f.methods.installExtension.mock.calls[0][6]!;
    f.hook.unmount();
    expectCancelled(await finish(run), 'Setting input cancelled');
    await act(async () => {
      old.resolve('late');
      old.cancel();
    });
    expect(signal.aborted).toBe(true);
    expect(received).not.toHaveBeenCalled();
    expect(f.context.reload).not.toHaveBeenCalled();
  });

  // 【補足】操作中に 2 本目の install を始めても、1 本目を中断・置き換えせず 2 本目を拒否することを検証。
  it('refuses a concurrent install without aborting or replacing the current permission', async () => {
    const f = fixture(marketplaceMetadata());
    const first = await begin(f.hook);
    const shown = permission(f.hook, 'choice');
    const second = await begin(f.hook);
    expectCancelled(await finish(second), 'Extension installation cancelled.');
    expect(f.hook.result.current.permission).toBe(shown);
    expect(f.hook.result.current.pending).toBe(true);
    expect(f.methods.parseInstallSource).toHaveBeenCalledTimes(1);
    await act(async () => {
      shown.cancel();
    });
    await finish(first);
  });

  // 【補足】インストール自体はコミット済み（committed）だが警告付きの失敗、スコープ保存失敗、
  // 再読み込み失敗を、まとめて 1 つの warning ステータスとして返し、インストールは再試行しないことを検証。
  // エラーメッセージ中の URL 認証情報（u:secret@）は表示から除去される（秘密情報の漏えい防止）。
  it('returns committed, scope and reload failures as one warning without repeating installation', async () => {
    const f = fixture();
    f.methods.installExtension.mockRejectedValueOnce(
      Object.assign(new Error('Committed; activation incomplete'), {
        code: 'extension_committed_with_warnings',
        committed: true,
        identity: { id: 'actual-install-id', name: 'owned' },
        warnings: [{ code: 'activation', error: 'Activation incomplete' }],
      }),
    );
    f.methods.setExtensionScope.mockImplementationOnce(() => {
      throw new Error('Scope save failed');
    });
    vi.mocked(f.context.reload).mockRejectedValueOnce(
      new Error('Reload https://u:secret@example.invalid failed'),
    );
    const run = await begin(f.hook, 'project', true);
    const outcome = await finish(run);
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.status.type).toBe('warning');
      expect(outcome.status.text).toContain('Installed extension "owned".');
      expect(outcome.status.text).toContain('Committed; activation incomplete');
      expect(outcome.status.text).toContain('Scope save failed');
      expect(outcome.status.text).toContain('Reload');
      expect(outcome.status.text).not.toContain('secret');
    }
    expect(f.methods.installExtension).toHaveBeenCalledTimes(1);
    expect(f.methods.setExtensionScope).toHaveBeenCalledExactlyOnceWith(
      'owned',
      'project',
    );
    expect(f.context.reload).toHaveBeenCalledTimes(1);
    expectSettled(f.hook);
  });

  // 【補足】コミット前の本当のインストール失敗はそのままエラーとして伝え、スコープ保存も再読み込みもしないことを検証。
  it('propagates a genuine install failure without recording scope or reloading', async () => {
    const f = fixture();
    f.methods.installExtension.mockRejectedValueOnce(
      new Error('Install failed before commit'),
    );
    const run = await begin(f.hook, 'project', true);
    expectCancelled(await finish(run), 'Install failed before commit');
    expect(f.methods.setExtensionScope).not.toHaveBeenCalled();
    expect(f.context.reload).not.toHaveBeenCalled();
    expect(f.hook.result.current.pending).toBe(false);
  });
});

// 【補足】ここから別のテスト対象: useDialogSelect（ダイアログ内リストのキー操作）。
// フォーカスされているリストだけがキー入力を購読することを確認する。
// key() は native.keyHandler に keypress イベントを発行してキー押下を再現する。
import { useDialogSelect } from './dialogs-shared.js';
import { NUMBER_SELECT_TIMEOUT_MS } from './dialogs-core.js';
const items = Array.from({ length: 15 }, (_, index) => ({
  key: `item-${index}`,
  value: `item-${index}`,
}));
function key(name: string) {
  subscriptionAct(() => {
    native.keyHandler!.emit('keypress', { name, sequence: name });
  });
}
afterEach(() => {
  vi.useRealTimers();
  native.keyHandler = null;
});

describe('useDialogSelect focused subscription ownership', () => {
  // 【補足】フォーカス中のリストだけが購読し（listener 数 1）、フォーカスが外れる・アンマウントで
  // 購読がすべて解除されることを、フォーカスの切替を 3 周して検証（購読の漏れ・重複の検出）。
  it('registers only the focused list and removes every subscription on unmount', () => {
    const emitter = new EventEmitter();
    native.keyHandler = emitter;
    const view = renderHook(
      ({ focused }) => {
        useDialogSelect({ items, focused });
        useDialogSelect({ items, focused: false });
        useDialogSelect({ items, focused: false });
      },
      { initialProps: { focused: false } },
    );
    expect(emitter.listenerCount('keypress')).toBe(0);
    for (let cycle = 0; cycle < 3; cycle++) {
      view.rerender({ focused: true });
      expect(emitter.listenerCount('keypress')).toBe(1);
      view.rerender({ focused: false });
      expect(emitter.listenerCount('keypress')).toBe(0);
    }
    view.unmount();
    expect(emitter.listenerCount('keypress')).toBe(0);
  });

  // 【補足】フォーカスが外れてもカーソル位置は保持され、外れている間のキーは無視され、
  // 再フォーカス後は最新の onSelect コールバックが呼ばれることを検証。
  it('keeps mounted cursor state and calls the latest callback after refocus', () => {
    const emitter = new EventEmitter();
    native.keyHandler = emitter;
    const first = vi.fn();
    const second = vi.fn();
    const view = renderHook(
      ({ focused, onSelect }) =>
        useDialogSelect({ items, focused, numbers: false, onSelect }),
      { initialProps: { focused: true, onSelect: first } },
    );
    key('down');
    expect(view.result.current.activeIndex).toBe(1);
    view.rerender({ focused: false, onSelect: second });
    key('return');
    expect(first).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();
    expect(emitter.listenerCount('keypress')).toBe(0);
    view.rerender({ focused: true, onSelect: second });
    expect(view.result.current.activeIndex).toBe(1);
    key('return');
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledExactlyOnceWith('item-1');
    expect(emitter.listenerCount('keypress')).toBe(1);
    view.unmount();
    expect(emitter.listenerCount('keypress')).toBe(0);
  });

  // 【補足】数字キー選択は一定時間（NUMBER_SELECT_TIMEOUT_MS）後に確定する仕組み。
  // 確定待ちの間にフォーカスが外れたら、その確定を取り消すことを検証。
  it('cancels an armed numeric commit when its mounted list loses focus', () => {
    vi.useFakeTimers();
    const emitter = new EventEmitter();
    native.keyHandler = emitter;
    const onSelect = vi.fn();
    const view = renderHook(
      ({ focused }) =>
        useDialogSelect({ items, focused, numbers: true, onSelect }),
      { initialProps: { focused: true } },
    );
    key('1');
    expect(onSelect).not.toHaveBeenCalled();
    view.rerender({ focused: false });
    subscriptionAct(() => {
      vi.advanceTimersByTime(NUMBER_SELECT_TIMEOUT_MS + 10);
    });
    expect(onSelect).not.toHaveBeenCalled();
    expect(emitter.listenerCount('keypress')).toBe(0);
    view.rerender({ focused: true });
    key('return');
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('item-0');
    view.unmount();
    expect(emitter.listenerCount('keypress')).toBe(0);
  });
});
