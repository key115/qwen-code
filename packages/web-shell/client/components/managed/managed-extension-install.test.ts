import { describe, expect, it, vi } from 'vitest';
import type { ManagedAgentProvider } from './managed-agent-provider';
import type {
  ManagedExtensionPackageOperation,
  ManagedExtensionSelection,
  ManagedExtensionSnapshot,
} from './managed-extension-types';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import {
  continueManagedExtensionInstall,
  createManagedExtensionInstall,
  managedExtensionSourceDigest,
  parseManagedExtensionInstall,
  isManagedExtensionInstallActive,
  queryManagedExtensionApplyReview,
  reviewManagedExtensionInstall,
} from './managed-extension-install';

// 【補足】このファイルの役割: 拡張機能パッケージを publish → settings → apply の 3 段階でセッションへ
// インストールする managed-extension-install.ts（ManagedExtensionInstaller.tsx から利用）を検証する。
// 各段階は冪等キー付きで送られ、進行状況（ジャーナル）はストレージに保存されて再読み込み後に再開される。
// そのため、応答を失った後でも書き込みを繰り返さない・回復中の状態を勝手に上書きしない・
// 秘密値やアーカイブ本体をジャーナルに残さない、といった性質が重要になる。
// 拡張 API（ManagedAgentProvider['extensions']）は api() が作る vi.fn() の偽物で置き換える。

// 【補足】インストール対象パッケージの pin と、セッションに既に入っている別の拡張 other。
const pin = {
  extensionId: 'ext_00000000-0000-4000-8000-000000000001',
  packageRevision: 2,
  packageDigest: 'a'.repeat(64),
};
const other = {
  ...pin,
  extensionId: 'ext_00000000-0000-4000-8000-000000000002',
};
// 【補足】snapshot = インストール前の構成（revision 7、other のみ）。
// active = インストール後に apply 操作が active になった構成（revision 8、other と pin）。
const snapshot: ManagedExtensionSnapshot = {
  sessionId: 'session',
  supported: true,
  revision: 7,
  extensions: [other],
  requestedExtensions: [other],
};
const active: ManagedExtensionSnapshot = {
  ...snapshot,
  revision: 8,
  extensions: [other, pin],
  requestedExtensions: [other, pin],
  operation: {
    operationId: '00000000-0000-4000-8000-000000000003',
    state: 'active',
    mode: 'apply',
    revision: 8,
  },
};
// 【補足】パッケージ公開操作が完了（settled）した結果。missing は「操作が見つからない（404）」応答を返す関数で、
// lookup 系の既定値として「前回の送信は無かった」状態を表す。
const publication: ManagedExtensionPackageOperation = {
  operationId: 'publish',
  extensionId: pin.extensionId,
  kind: 'publish',
  state: 'settled',
  revision: pin.packageRevision,
  packageDigest: pin.packageDigest,
};
const missing = () =>
  Promise.reject(new JavaManagedAgentHttpError(404, 'not_found', 'Not found'));

// 【補足】拡張 API の偽物を作る。既定では照会は snapshot、公開は publication、lookup は 404、
// 設定保存は settingsRevision 3、apply / resume は active を返す。各テストで mockResolvedValue 等で上書きする。
// `ReturnType<typeof api>` は関数の戻り値型を取り出す型演算子で、asManagement は偽物を本物の型へ二重キャストする。
function api() {
  return {
    query: vi.fn(async () => snapshot),
    importPackage: vi.fn(async () => publication),
    lookupPackageOperation: vi.fn(missing),
    lookupApplyOperation: vi.fn(missing),
    saveSettings: vi.fn(async () => ({
      ...publication,
      kind: 'settings',
      revision: 3,
    })),
    apply: vi.fn(
      async (_session: string, _selection: ManagedExtensionSelection) => active,
    ),
    resume: vi.fn(async () => active),
  };
}
type Api = ReturnType<typeof api>;
const asManagement = (value: Api) =>
  value as unknown as NonNullable<ManagedAgentProvider['extensions']>;
// 【補足】インストールコマンド（ジャーナルの初期値）と元アーカイブの Blob を作るヘルパー。
// sourceDigest は managedExtensionSourceDigest() でアーカイブの SHA-256 を計算して埋める。
async function command(settingsKeys: string[] = []) {
  const source = new Blob(['original archive']);
  return {
    source,
    value: createManagedExtensionInstall(
      {
        workspaceId: 'workspace',
        sessionId: 'session',
        metadata: {
          sourceKind: 'skill',
          target: { platform: 'linux', arch: 'x64' },
          sourceDigest: await managedExtensionSourceDigest(source),
          compilerVersion: 1,
        },
        expectedSettingsRevision: 0,
        settingsKeys,
      },
      snapshot,
    ),
  };
}

describe('Managed installation receipts', () => {
  // 【補足】apply 段階の結果が「確定的に失敗（failed）」と判明する 3 経路（lookup で判明 / resume で判明 /
  // apply の応答で判明）のいずれでも、applySubmitted を false に戻して保存し、パッケージを再公開しないこと、
  // その後の見直し（reviewManagedExtensionInstall）では最新の構成 revision（9）と新しい applyKey で
  // やり直すコマンドになり、pin・publishKey・settingsKey は元のまま凍結されることを検証する。
  it.each(['lookup', 'resume', 'apply'])(
    're-reviews a definitively failed %s without republishing its frozen input',
    async (path) => {
      const input = await command();
      input.value.pin = pin;
      input.value.stage = 'apply';
      input.value.applySubmitted = true;
      const client = api();
      const failed = {
        ...active,
        operation: { ...active.operation!, state: 'failed' },
      };
      if (path === 'lookup')
        client.lookupApplyOperation.mockResolvedValue(failed as never);
      else if (path === 'resume') {
        client.lookupApplyOperation.mockResolvedValue({
          ...failed,
          operation: { ...failed.operation, state: 'recovery_required' },
        } as never);
        client.resume.mockResolvedValue(failed);
      } else client.apply.mockResolvedValue(failed);
      const progress = vi.fn();
      await continueManagedExtensionInstall(
        asManagement(client),
        input.value,
        undefined,
        undefined,
        { clientId: 'client' },
        progress,
      );
      const saved = progress.mock.lastCall![0];
      expect(saved.applySubmitted).toBe(false);
      expect(client.importPackage).not.toHaveBeenCalled();
      client.lookupApplyOperation.mockResolvedValue(failed as never);
      client.query.mockResolvedValue({ ...snapshot, revision: 9 });
      const reviewed = await reviewManagedExtensionInstall(
        asManagement(client),
        saved,
        { clientId: 'client' },
      );
      expect(client.query).toHaveBeenCalledOnce();
      expect(reviewed).toEqual({
        ...saved,
        expectedConfigRevision: 9,
        extensions: snapshot.extensions,
        applyKey: expect.any(String),
      });
      expect(reviewed!.applyKey).not.toBe(saved.applyKey);
      expect(reviewed!.pin).toEqual(pin);
      expect(reviewed!.publishKey).toBe(input.value.publishKey);
      expect(reviewed!.settingsKey).toBe(input.value.settingsKey);
    },
  );

  // 【補足】前回の apply 操作が回復待ち・保留中、または以前の構成への回復（recoverPrevious）が失敗した場合は、
  // 'recovery' を含む例外で止め、現在の構成照会も apply もしないことを検証する（元の障壁 barrier を保つ）。
  // `$mode/$state` はテスト名に各ケースのプロパティ値を埋め込む it.each の書式。
  it.each([
    { state: 'recovery_required', mode: 'apply' },
    { state: 'pending', mode: 'apply' },
    { state: 'failed', mode: 'recoverPrevious' },
  ])('preserves the original barrier for $mode/$state', async (operation) => {
    const client = api();
    client.lookupApplyOperation.mockResolvedValue({
      ...active,
      operation: { ...active.operation!, ...operation },
    } as never);
    await expect(
      queryManagedExtensionApplyReview(
        asManagement(client),
        'session',
        'original-key',
        true,
        { clientId: 'client' },
      ),
    ).rejects.toThrow('recovery');
    expect(client.query).not.toHaveBeenCalled();
    expect(client.apply).not.toHaveBeenCalled();
  });

  // 【補足】前回の apply が失敗と確認できても、現在のセッション構成が別の操作で保留中（recovery_required）なら
  // 'pending' 例外で止め、apply をしないことを検証する。
  it('refuses a newly pending Session after proving the original apply failed', async () => {
    const client = api();
    client.lookupApplyOperation.mockResolvedValue({
      ...active,
      operation: { ...active.operation!, state: 'failed' },
    } as never);
    client.query.mockResolvedValue({
      ...snapshot,
      operation: { ...active.operation!, state: 'recovery_required' },
    });
    await expect(
      queryManagedExtensionApplyReview(
        asManagement(client),
        'session',
        'original-key',
        true,
        { clientId: 'client' },
      ),
    ).rejects.toThrow('pending');
    expect(client.query).toHaveBeenCalledOnce();
    expect(client.apply).not.toHaveBeenCalled();
  });

  // 【補足】通常のインストールの流れ: 公開 1 回 → 設定値を settingsKey 付きで保存 → 既存 other に
  // 新しい pin（settingsRevision 3 付き）を加えた構成を applyKey 付きで apply、を検証する。
  // あわせて、進捗コールバックに渡されたジャーナルに秘密値（API_TOKEN の値）とアーカイブ本体が含まれないことを確認する。
  it('merges one package into the frozen selection and stores no input or credential values', async () => {
    const client = api();
    const input = await command(['API_TOKEN']);
    const journal: unknown[] = [];
    await continueManagedExtensionInstall(
      asManagement(client),
      input.value,
      input.source,
      { API_TOKEN: 'never-store-this' },
      { clientId: 'client' },
      (value) => journal.push(value),
    );
    expect(client.importPackage).toHaveBeenCalledOnce();
    expect(client.saveSettings).toHaveBeenCalledWith(
      'workspace',
      pin.extensionId,
      0,
      { API_TOKEN: 'never-store-this' },
      expect.objectContaining({ idempotencyKey: input.value.settingsKey }),
    );
    expect(client.apply).toHaveBeenCalledWith(
      'session',
      {
        expectedConfigRevision: 7,
        extensions: [other, { ...pin, settingsRevision: 3 }],
      },
      expect.objectContaining({ idempotencyKey: input.value.applyKey }),
    );
    expect(JSON.stringify(journal)).not.toContain('never-store-this');
    expect(JSON.stringify(journal)).not.toContain('original archive');
  });

  // 【補足】公開と設定保存の応答を失った（実際はサーバーで完了している）状況を lookupPackageOperation で再現し、
  // 結果を回収して importPackage / saveSettings を再実行せず、回収した settingsRevision（5）で apply することを検証する。
  it('recovers settled publication and settings after lost responses without repeating writes', async () => {
    const client = api();
    client.lookupPackageOperation.mockImplementation(
      async (_workspace?: unknown, kind?: unknown) => ({
        ...publication,
        kind: String(kind),
        revision: kind === 'settings' ? 5 : 2,
      }),
    );
    const input = await command(['TOKEN']);
    await continueManagedExtensionInstall(
      asManagement(client),
      input.value,
      undefined,
      undefined,
      { clientId: 'client' },
      vi.fn(),
    );
    expect(client.importPackage).not.toHaveBeenCalled();
    expect(client.saveSettings).not.toHaveBeenCalled();
    expect(client.apply.mock.calls[0]?.[1]).toEqual({
      expectedConfigRevision: 7,
      extensions: [other, { ...pin, settingsRevision: 5 }],
    });
  });

  // 【補足】前回の apply 操作が回復待ち（recovery_required）として見つかった場合、apply を再送せず、
  // その operationId で resume（続行）することを検証する。
  it('queries and continues the original pending apply instead of resubmitting it', async () => {
    const client = api();
    const input = await command();
    input.value.pin = pin;
    input.value.stage = 'apply';
    client.lookupApplyOperation.mockResolvedValue({
      ...active,
      operation: { ...active.operation!, state: 'recovery_required' },
    } as never);
    await continueManagedExtensionInstall(
      asManagement(client),
      input.value,
      undefined,
      undefined,
      { clientId: 'client' },
      vi.fn(),
    );
    expect(client.resume).toHaveBeenCalledWith(
      'session',
      active.operation!.operationId,
      false,
      { clientId: 'client' },
    );
    expect(client.apply).not.toHaveBeenCalled();
  });

  // 【補足】lookup 自体が失敗した場合（前回送信の有無が不明）や、再選択されたアーカイブの内容が
  // 保存済みの sourceDigest と異なる場合は、公開も apply もせずに例外で止めることを検証する。
  it('does not mutate when lookup fails or the reselected input differs', async () => {
    const client = api();
    const input = await command();
    client.lookupPackageOperation.mockRejectedValueOnce(
      new Error('unavailable'),
    );
    await expect(
      continueManagedExtensionInstall(
        asManagement(client),
        input.value,
        input.source,
        undefined,
        { clientId: 'client' },
        vi.fn(),
      ),
    ).rejects.toThrow('unavailable');
    await expect(
      continueManagedExtensionInstall(
        asManagement(client),
        input.value,
        new Blob(['changed']),
        undefined,
        { clientId: 'client' },
        vi.fn(),
      ),
    ).rejects.toThrow('changed');
    expect(client.importPackage).not.toHaveBeenCalled();
    expect(client.apply).not.toHaveBeenCalled();
  });

  // 【補足】公開の直後に中断シグナル（AbortSignal）が発火したら、設定保存や apply へ進まずに止まることを検証する。
  it('stops before settings or apply when the selected target is aborted after publication', async () => {
    const client = api();
    const input = await command(['TOKEN']);
    const abort = new AbortController();
    client.importPackage.mockImplementation(async () => {
      abort.abort();
      return publication;
    });
    await expect(
      continueManagedExtensionInstall(
        asManagement(client),
        input.value,
        input.source,
        { TOKEN: 'value' },
        { clientId: 'client', signal: abort.signal },
        vi.fn(),
      ),
    ).rejects.toThrow();
    expect(client.saveSettings).not.toHaveBeenCalled();
    expect(client.apply).not.toHaveBeenCalled();
  });

  // 【補足】ジャーナルの復元（parseManagedExtensionInstall）は、ワークスペース/セッションが一致し、
  // 既知の公開フィールドだけを持つ場合に限り成功することを検証する。別セッション・秘密値の混入・
  // metadata への未知フィールド追加はいずれも undefined（復元しない）になる。
  it('accepts only scoped, public journal fields', async () => {
    const input = await command(['TOKEN']);
    expect(
      parseManagedExtensionInstall(
        JSON.stringify(input.value),
        'workspace',
        'session',
      ),
    ).toEqual(input.value);
    expect(
      parseManagedExtensionInstall(
        JSON.stringify(input.value),
        'workspace',
        'another-session',
      ),
    ).toBeUndefined();
    expect(
      parseManagedExtensionInstall(
        JSON.stringify({ ...input.value, secretValues: { TOKEN: 'secret' } }),
        'workspace',
        'session',
      ),
    ).toBeUndefined();
    expect(
      parseManagedExtensionInstall(
        JSON.stringify({
          ...input.value,
          metadata: { ...input.value.metadata, recipe: { token: 'secret' } },
        }),
        'workspace',
        'session',
      ),
    ).toBeUndefined();
  });

  // 【補足】ランタイム（実行環境）上のスキルの凍結スナップショット（runtimeSnapshot）からインストールする場合、
  // ジャーナルとして往復できること、ローカルのアーカイブを読まずに importRuntimeSkill を publishKey 付きで
  // 呼び、importPackage は呼ばないことを検証する。
  it('publishes a frozen Runtime snapshot without reading a local source', async () => {
    const input = await command();
    input.value.runtimeSnapshot = {
      sessionId: 'session',
      owner: { bindingId: 'binding', generation: '2' },
      operationId: 'operation',
      preparationId: 'prepared',
      sourceDigest: input.value.metadata.sourceDigest,
      byteLength: 42,
      target: input.value.metadata.target,
    };
    expect(
      parseManagedExtensionInstall(
        JSON.stringify(input.value),
        'workspace',
        'session',
      ),
    ).toEqual(input.value);
    const client = {
      ...api(),
      importRuntimeSkill: vi.fn(async () => publication),
    };
    await continueManagedExtensionInstall(
      client as unknown as NonNullable<ManagedAgentProvider['extensions']>,
      input.value,
      undefined,
      undefined,
      { clientId: 'client' },
      vi.fn(),
    );
    expect(client.importRuntimeSkill).toHaveBeenCalledWith(
      'session',
      input.value.runtimeSnapshot,
      expect.objectContaining({ idempotencyKey: input.value.publishKey }),
    );
    expect(client.importPackage).not.toHaveBeenCalled();
  });

  // 【補足】isManagedExtensionInstallActive() は、apply モードの操作が active で、かつ構成に pin が含まれる
  // 場合だけ true を返すことを検証する。以前の構成への回復（recoverPrevious）中や、pin が構成に無い場合は
  // 「インストール済み」と誤表示しない。
  it('does not call restored content installed merely because recovery is active', async () => {
    const input = await command();
    input.value.pin = pin;
    expect(isManagedExtensionInstallActive(input.value, active)).toBe(true);
    expect(
      isManagedExtensionInstallActive(input.value, {
        ...active,
        operation: { ...active.operation!, mode: 'recoverPrevious' },
      }),
    ).toBe(false);
    expect(
      isManagedExtensionInstallActive(input.value, {
        ...active,
        extensions: [other],
      }),
    ).toBe(false);
  });
});
