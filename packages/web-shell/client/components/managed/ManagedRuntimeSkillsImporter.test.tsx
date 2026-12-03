// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import type { ManagedAgentProvider } from './managed-agent-provider';
import type { ManagedExtensionSelection } from './managed-extension-types';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import { ManagedRuntimeSkillsImporter } from './ManagedRuntimeSkillsImporter';

// 【補足】このファイルの役割: マネージドモードで、実行中のランタイム（セッションのサンドボックス環境）の
// `.qwen/skills/` にあるスキルを見つけ、拡張パッケージとして公開・セッションに適用する
// ManagedRuntimeSkillsImporter.tsx のテスト。処理の流れは:
//   1. 「Scan current Runtime」で候補を探す（自動では探さない＝受動的）
//   2. 候補を選び「Review package」でランタイムのスナップショット（内容・ダイジェスト）を確定させる
//   3. 「Install」で importRuntimeSkill（公開）→ apply（セッションへ適用）
// ランタイムの所有者（owner: bindingId と generation）がスキャン時と一致しない場合は取り込まない。
// 途中経過は sessionStorage のジャーナルに保存し、冪等キーで再試行の安全性を担保する。
// 呼び出し元は ManagedExtensionsManagerPage.tsx。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
// 【補足】ランタイムの所有者識別子。generation はランタイムが作り直されるたびに変わる世代番号。
const owner = { bindingId: 'binding', generation: '2' };
const pin = {
  extensionId: 'ext_00000000-0000-4000-8000-000000000001',
  packageRevision: 1,
  packageDigest: 'a'.repeat(64),
};
// 【補足】`as const` でリテラル型（'linux' / 'x64'）として扱わせ、string に広がらないようにする。
const target = { platform: 'linux' as const, arch: 'x64' as const };
const snapshot = {
  sessionId: 'session',
  supported: true,
  revision: 4,
  extensions: [],
  requestedExtensions: [],
  selfService: {
    supported: true,
    canApply: true,
    runtimeSkillImportSupported: true,
  },
};
const catalog = {
  supported: true,
  extensions: [],
  selfService: { supported: true, canPublish: true },
};
// 【補足】runtimeSkillSnapshot が返す「公開準備済み」の参照情報（操作 ID・準備 ID・ソースのダイジェスト・検査結果）。
const prepared = {
  sessionId: 'session',
  owner,
  operationId: '00000000-0000-4000-8000-000000000003',
  preparationId: '00000000-0000-4000-8000-000000000004',
  sourceDigest: 'b'.repeat(64),
  byteLength: 42,
  target,
  inspection: {
    manifest: {
      schemaVersion: 1,
      compilerVersion: 1,
      name: 'pdf',
      version: '1',
      target,
      components: ['skills'],
    },
    fileCount: 1,
    files: ['skills/pdf/SKILL.md'],
    truncated: false,
    skills: [{ name: 'pdf:pdf', description: 'PDF tools' }],
    mcpServers: [],
    settings: [],
  },
};
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  sessionStorage.clear();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});
// 【補足】操作の照会で 404（見つからない）を返すモック実装。
const missing = async () => {
  throw new JavaManagedAgentHttpError(404, 'not_found', 'Missing');
};
// 【補足】拡張機能 API のモック一式。runtimeSkillCandidates は .qwen/skills/pdf という互換性のある候補 1 件を返す。
function api() {
  return {
    storageScope: 'scope',
    query: vi.fn(async () => snapshot),
    runtimeSkillCandidates: vi.fn(async () => ({
      sessionId: 'session',
      owner,
      candidates: [
        {
          name: 'pdf',
          description: 'PDF tools',
          path: '.qwen/skills/pdf',
          digest: 'c'.repeat(64),
          shadowed: false,
          compatible: true,
        },
      ],
    })),
    runtimeSkillSnapshot: vi.fn(async () => prepared),
    importRuntimeSkill: vi.fn(async () => ({
      operationId: 'publication',
      extensionId: pin.extensionId,
      kind: 'publish',
      state: 'settled',
      revision: 1,
      packageDigest: pin.packageDigest,
    })),
    lookupPackageOperation: vi.fn(missing),
    lookupApplyOperation: vi.fn(missing),
    apply: vi.fn(
      async (_session: string, selection: ManagedExtensionSelection) => ({
        ...snapshot,
        revision: 5,
        extensions: selection.extensions,
        requestedExtensions: selection.extensions,
        operation: {
          operationId: '00000000-0000-4000-8000-000000000002',
          state: 'active',
          mode: 'apply',
          revision: 5,
        },
      }),
    ),
  };
}
// 【補足】supported=false にするとランタイムからのスキル取り込みに未対応の実行プロファイルを模擬できる。
async function render(client: ReturnType<typeof api>, supported = true) {
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <ManagedRuntimeSkillsImporter
          provider={
            {
              storageKey: 'provider',
              extensions: client,
            } as unknown as ManagedAgentProvider
          }
          workspaceId="workspace"
          sessionId="session"
          catalog={catalog}
          snapshot={{
            ...snapshot,
            selfService: {
              ...snapshot.selfService,
              runtimeSkillImportSupported: supported,
            },
          }}
          onChanged={vi.fn()}
        />
      </I18nProvider>,
    ),
  );
}
const button = (name: string) =>
  [...container.querySelectorAll<HTMLButtonElement>('button')].find(
    (entry) => entry.textContent === name,
  )!;
// 【補足】スキャンを実行し、最初の候補（ラジオボタン）を選ぶヘルパー。
async function scan() {
  await act(async () => button('Scan current Runtime').click());
  await act(async () =>
    container.querySelector<HTMLInputElement>('input[type=radio]')!.click(),
  );
}

// 【補足】正常系: 描画だけでは候補探索しない、選択だけでは公開しない、レビューで所有者・パス・ダイジェスト付きの
// スナップショットを確定させ、インストールでその参照（検査結果を除く）を冪等キー付きで公開し apply することを検証。
it('keeps discovery passive and confirms an exact owner-bound snapshot before importing and applying', async () => {
  const client = api();
  await render(client);
  expect(client.runtimeSkillCandidates).not.toHaveBeenCalled();
  await scan();
  expect(client.importRuntimeSkill).not.toHaveBeenCalled();
  await act(async () => button('Review package').click());
  expect(client.runtimeSkillSnapshot).toHaveBeenCalledWith(
    'session',
    { owner, path: '.qwen/skills/pdf', digest: 'c'.repeat(64), target },
    expect.any(Object),
  );
  expect(container.textContent).toContain('skills/pdf/SKILL.md');
  await act(async () => button('Install into current session').click());
  const { inspection: _inspection, ...reference } = prepared;
  expect(client.importRuntimeSkill).toHaveBeenCalledWith(
    'session',
    reference,
    expect.objectContaining({ idempotencyKey: expect.any(String) }),
  );
  expect(client.apply).toHaveBeenCalledWith(
    'session',
    { expectedConfigRevision: 4, extensions: [pin] },
    expect.any(Object),
  );
  expect(container.textContent).toContain('Installed in the selected session');
});

// 【補足】スナップショットの所有者の世代（generation）がスキャン時と異なれば、取り込まず、自動で再スキャンもせず、
// 「ランタイムのソースを確認できない」と表示してインストールを無効化することを検証。
it('rejects a changed Runtime owner without importing or rescanning automatically', async () => {
  const client = api();
  client.runtimeSkillSnapshot.mockResolvedValue({
    ...prepared,
    owner: { ...owner, generation: '3' },
  });
  await render(client);
  await scan();
  await act(async () => button('Review package').click());
  expect(client.runtimeSkillCandidates).toHaveBeenCalledOnce();
  expect(client.importRuntimeSkill).not.toHaveBeenCalled();
  expect(button('Install into current session').disabled).toBe(true);
  expect(container.textContent).toContain(
    'Runtime source could not be confirmed',
  );
});

// 【補足】取り込みに未対応の実行プロファイルでは、機能の UI 自体を表示せず探索 API も呼ばないことを検証。
it('does not expose or invoke discovery for an unqualified execution profile', async () => {
  const client = api();
  await render(client, false);
  expect(container.querySelector('[data-managed-runtime-skills]')).toBeNull();
  expect(client.runtimeSkillCandidates).not.toHaveBeenCalled();
});

// 【補足】apply が失敗（failed）または構成リビジョン競合（409）の場合、「現在の選択をレビュー」で
// 最新リビジョンと新しい apply キーで作り直し、公開済みの情報（publishKey・pin・スナップショット等）は再利用して
// 再公開しないことを検証。成功後はジャーナルを削除する。
it.each(['failed', 'revision conflict'])(
  're-reviews %s with a fresh apply key without republishing the Runtime snapshot',
  async (failure) => {
    const client = api();
    const failed = {
      ...snapshot,
      operation: {
        operationId: '00000000-0000-4000-8000-000000000002',
        state: 'failed',
        mode: 'apply',
        revision: 5,
      },
    };
    if (failure === 'failed')
      client.apply.mockResolvedValueOnce(failed as never);
    else
      client.apply.mockRejectedValueOnce(
        new JavaManagedAgentHttpError(
          409,
          'extension_config_revision_conflict',
          'Conflict',
        ),
      );
    await render(client);
    await scan();
    await act(async () => button('Review package').click());
    await act(async () => button('Install into current session').click());
    const key = 'managed-runtime-skill-install:scope:workspace:session';
    const original = JSON.parse(sessionStorage.getItem(key)!);
    expect(original.applySubmitted).toBe(false);
    client.query.mockResolvedValue({ ...snapshot, revision: 6 });
    client.lookupApplyOperation.mockImplementation(
      async (...args: unknown[]) => {
        if (failure === 'failed' && args[1] === original.applyKey)
          return failed as never;
        return missing();
      },
    );
    await act(async () => button('Review current selection').click());
    const reviewed = JSON.parse(sessionStorage.getItem(key)!);
    expect(reviewed.expectedConfigRevision).toBe(6);
    expect(reviewed.applyKey).not.toBe(original.applyKey);
    for (const field of ['publishKey', 'settingsKey', 'pin', 'runtimeSnapshot'])
      expect(reviewed[field]).toEqual(original[field]);
    client.apply.mockImplementation(async (_session, selection) => ({
      ...snapshot,
      revision: 7,
      extensions: selection.extensions,
      requestedExtensions: selection.extensions,
      operation: { ...failed.operation, state: 'active', revision: 7 },
    }));
    await act(async () => button('Retry original request').click());
    expect(client.apply.mock.calls[1][1].expectedConfigRevision).toBe(6);
    expect(client.importRuntimeSkill).toHaveBeenCalledOnce();
    expect(sessionStorage.getItem(key)).toBeNull();
  },
);

// 【補足】apply の送信後に応答が失われ結果不明なら、照会が 404 でも「失敗」と決めつけず、
// 元のキーのジャーナルを保持し、再レビュー（新しいキーでの作り直し）を行わないことを検証（二重適用の防止）。
it('keeps an unknown submitted Runtime apply on its original key when lookup returns 404', async () => {
  const client = api();
  client.apply.mockRejectedValueOnce(new TypeError('Response lost'));
  await render(client);
  await scan();
  await act(async () => button('Review package').click());
  await act(async () => button('Install into current session').click());
  const key = 'managed-runtime-skill-install:scope:workspace:session';
  const original = sessionStorage.getItem(key)!;
  expect(JSON.parse(original).applySubmitted).toBe(true);
  client.query.mockClear();
  await act(async () => button('Review current selection').click());
  expect(sessionStorage.getItem(key)).toBe(original);
  expect(client.query).not.toHaveBeenCalled();
  expect(client.apply).toHaveBeenCalledOnce();
});
