// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import type { ManagedAgentProvider } from './managed-agent-provider';
import type {
  ManagedExtensionInspection,
  ManagedExtensionSnapshot,
  ManagedExtensionSelection,
} from './managed-extension-types';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import { createManagedExtensionInstall } from './managed-extension-install';
import {
  ManagedExtensionInstaller,
  buildManagedMcpInput,
} from './ManagedExtensionInstaller';

// 【補足】このファイルの役割: マネージドモードで MCP サーバーやスキルを「拡張機能パッケージ」として作成・公開し、
// 現在のセッションへインストールする ManagedExtensionInstaller.tsx のテスト。インストールは次の多段階処理:
//   1. previewPackage: 入力からパッケージを組み立て、公開せずに実際の中身をレビュー（確認）する
//   2. importPackage: パッケージを公開（アップロード）する
//   3. saveSettings: 秘密情報（TOKEN 等）を設定として別保存する（パッケージ本体には含めない）
//   4. apply: セッションの拡張構成に反映する
// 途中でリロードや通信断が起きても再開できるよう、進捗を sessionStorage に「ジャーナル」として保存し、
// 冪等キー（idempotencyKey）で二重実行を防ぐ。テストではこの順序・秘密情報の非混入・再開・
// 認証ヘッダーの検証（buildManagedMcpInput）を確認する。
// 呼び出し元は ManagedExtensionsManagerPage.tsx と ManagedMcpManagerPage.tsx。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
// 【補足】公開済みパッケージを特定する「ピン」（拡張 ID・パッケージのリビジョン・内容ダイジェスト）。
const pin = {
  extensionId: 'ext_00000000-0000-4000-8000-000000000001',
  packageRevision: 1,
  packageDigest: 'a'.repeat(64),
};
// 【補足】セッションの現在の拡張構成（revision 4、セルフサービスでの適用が可能）。
const snapshot: ManagedExtensionSnapshot = {
  sessionId: 'session',
  supported: true,
  revision: 4,
  extensions: [],
  requestedExtensions: [],
  selfService: { supported: true, canApply: true },
};
// 【補足】ワークスペースの拡張カタログ（公開権限あり）。
const catalog = {
  supported: true,
  extensions: [],
  selfService: { supported: true, canPublish: true },
};
// 【補足】previewPackage が返すパッケージの中身の検査結果（manifest・ファイル一覧・MCP サーバー・秘密設定）。
const inspection: ManagedExtensionInspection = {
  manifest: {
    schemaVersion: 1,
    compilerVersion: 1,
    name: 'docs',
    version: '1',
    target: { platform: 'linux', arch: 'x64' },
    components: ['mcp', 'settings'],
  },
  fileCount: 1,
  files: ['qwen-extension.json'],
  truncated: false,
  skills: [],
  mcpServers: [
    { name: 'docs', recipe: { command: 'node', args: [] }, redacted: false },
  ],
  settings: [{ name: 'TOKEN', envVar: 'TOKEN', sensitive: true }],
};
// 【補足】importPackage（公開）成功時の操作レシート。
const published = {
  operationId: 'published',
  extensionId: pin.extensionId,
  kind: 'publish',
  state: 'settled',
  revision: 1,
  packageDigest: pin.packageDigest,
};
// 【補足】過去の操作の照会で「見つからない」（404）を返すモック実装。
const missing = async () => {
  throw new JavaManagedAgentHttpError(404, 'not_found', 'Missing');
};
let container: HTMLDivElement;
let root: Root;
// 【補足】jsdom の Blob に arrayBuffer() が無い（または不完全な）ため、FileReader を使う実装に差し替える。
// 元の定義をここで保存し、afterEach で元に戻す。
const arrayBuffer = Object.getOwnPropertyDescriptor(
  Blob.prototype,
  'arrayBuffer',
);
beforeEach(() => {
  sessionStorage.clear();
  Object.defineProperty(Blob.prototype, 'arrayBuffer', {
    configurable: true,
    value() {
      return new Promise<ArrayBuffer>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as ArrayBuffer);
        reader.onerror = reject;
        reader.readAsArrayBuffer(this);
      });
    },
  });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  if (arrayBuffer)
    Object.defineProperty(Blob.prototype, 'arrayBuffer', arrayBuffer);
  else Reflect.deleteProperty(Blob.prototype, 'arrayBuffer');
});
// 【補足】拡張機能 API（provider.extensions）のモック一式を作る。apply は渡された選択をそのまま反映し、
// 操作状態 'active'（適用開始済み）を返す。
function api() {
  return {
    storageScope: 'scope',
    query: vi.fn(async () => snapshot),
    previewPackage: vi.fn(async () => inspection),
    importPackage: vi.fn(async () => published),
    lookupPackageOperation: vi.fn(missing),
    lookupApplyOperation: vi.fn(missing),
    settings: vi.fn(async () => ({ settingsRevision: 0, configuredKeys: [] })),
    saveSettings: vi.fn(async () => ({
      ...published,
      kind: 'settings',
      revision: 2,
    })),
    apply: vi.fn(
      async (
        _session: string,
        selection: ManagedExtensionSelection,
        _options?: { idempotencyKey?: string },
      ) => ({
        ...snapshot,
        extensions: selection.extensions,
        requestedExtensions: selection.extensions,
        revision: 5,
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
// 【補足】インストーラーを描画するヘルパー。key を変えると React が別コンポーネントとして作り直すため、
// 「ページのリロード」を模擬できる。editor を渡すと既存拡張の編集モードになる。
async function render(
  client: ReturnType<typeof api>,
  key = 'initial',
  kind: 'skill' | 'mcp' = 'mcp',
  onInstalled = vi.fn(),
  editor: {
    editing?: { extensionId: string; inspection: ManagedExtensionInspection };
    onExitEdit?: () => void;
  } = {},
) {
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <ManagedExtensionInstaller
          key={key}
          provider={
            {
              storageKey: 'provider',
              extensions: client,
            } as unknown as ManagedAgentProvider
          }
          workspaceId="workspace"
          sessionId="session"
          catalog={catalog}
          snapshot={snapshot}
          initialKind={kind}
          onChanged={vi.fn()}
          onInstalled={onInstalled}
          {...editor}
        />
      </I18nProvider>,
    ),
  );
}
// 【補足】aria-label で入力欄を特定し、ネイティブ setter で値を設定して input イベントを発火させる
// （React の制御コンポーネントに値の変更を認識させるため）。
async function edit(label: string, value: string) {
  const input = container.querySelector<HTMLInputElement>(
    `[aria-label="${label}"]`,
  )!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
const button = (name: string) =>
  [...container.querySelectorAll<HTMLButtonElement>('button')].find(
    (entry) => entry.textContent === name,
  )!;

// 【補足】正常系の全工程: レビュー前はインストール不可、レビューでは公開しない、インストールで
// 公開 → 秘密設定の保存 → apply が 1 回ずつ行われ、完了後にジャーナルが削除されること、
// そして公開したパッケージ本体に秘密値（private-token）が含まれないことを検証。
it('reviews actual package contents without publication, then installs once while keeping secrets out of the source and journal', async () => {
  const client = api();
  const onInstalled = vi.fn();
  await render(client, 'initial', 'mcp', onInstalled);
  await edit('Name (optional for archives)', 'docs');
  await edit('Executable command', 'node');
  await edit('Secret setting names, separated by commas', 'TOKEN');
  await edit('TOKEN', 'private-token');
  expect(button('Install into current session').disabled).toBe(true);
  await act(async () => {
    button('Review package').click();
    await vi.waitFor(() =>
      expect(client.previewPackage).toHaveBeenCalledOnce(),
    );
  });
  expect(client.previewPackage).toHaveBeenCalledOnce();
  expect(client.importPackage).not.toHaveBeenCalled();
  expect(onInstalled).not.toHaveBeenCalled();
  expect(
    container.querySelector('[data-managed-package-preview]')?.textContent,
  ).toContain('qwen-extension.json');
  expect(button('Install into current session').disabled).toBe(false);
  await act(async () => {
    button('Install into current session').click();
    await vi.waitFor(() => expect(client.apply).toHaveBeenCalledOnce());
  });
  expect(client.importPackage).toHaveBeenCalledOnce();
  expect(client.saveSettings).toHaveBeenCalledWith(
    'workspace',
    pin.extensionId,
    0,
    { TOKEN: 'private-token' },
    expect.any(Object),
  );
  expect(client.apply).toHaveBeenCalledWith(
    'session',
    {
      expectedConfigRevision: 4,
      extensions: [{ ...pin, settingsRevision: 2 }],
    },
    expect.any(Object),
  );
  expect(container.textContent).toContain('Installed in the selected session');
  expect(onInstalled).toHaveBeenCalledOnce();
  expect(
    sessionStorage.getItem('managed-extension-install:scope:workspace:session'),
  ).toBeNull();
  const source = client.importPackage.mock.calls[0]?.[3] as unknown as Blob;
  expect(new TextDecoder().decode(await source.arrayBuffer())).not.toContain(
    'private-token',
  );
});

// 【補足】既存 MCP パッケージを編集して再公開するとき、UI に入力欄の無い timeout などの宣言値を落とさないことを検証。
it('preserves the declared timeout when editing and republishing an MCP package', async () => {
  const client = api();
  const editingInspection: ManagedExtensionInspection = {
    ...inspection,
    mcpServers: [
      {
        ...inspection.mcpServers[0]!,
        recipe: { ...inspection.mcpServers[0]!.recipe, timeout: 120 },
      },
    ],
  };
  client.previewPackage.mockResolvedValue(editingInspection);
  await render(client, 'edit', 'mcp', vi.fn(), {
    editing: { extensionId: pin.extensionId, inspection: editingInspection },
  });
  await edit('TOKEN', 'private-token');
  await act(async () => {
    button('Review package').click();
    await vi.waitFor(() =>
      expect(client.previewPackage).toHaveBeenCalledOnce(),
    );
  });
  await act(async () => {
    button('Install into current session').click();
    await vi.waitFor(() => expect(client.apply).toHaveBeenCalledOnce());
  });
  const source = client.importPackage.mock.calls[0]?.[3] as unknown as Blob;
  const document = JSON.parse(
    new TextDecoder().decode(await source.arrayBuffer()),
  );
  expect(document.recipe.timeout).toBe(120);
});

// 【補足】apply の結果が 'recovery_required'（適用が開始されていない）なら完了扱いにせず、
// ジャーナルを apply 段階のまま残すことを検証。
it('keeps editing when apply has not become active', async () => {
  const client = api();
  client.previewPackage.mockResolvedValue({ ...inspection, settings: [] });
  client.apply.mockImplementation(async (_session, selection) => ({
    ...snapshot,
    requestedExtensions: selection.extensions,
    operation: {
      operationId: '00000000-0000-4000-8000-000000000002',
      state: 'recovery_required',
      mode: 'apply',
      revision: 5,
    },
  }));
  const onInstalled = vi.fn();
  await render(client, 'initial', 'mcp', onInstalled);
  await edit('Name (optional for archives)', 'docs');
  await edit('Executable command', 'node');
  await act(async () => {
    button('Review package').click();
    await vi.waitFor(() =>
      expect(client.previewPackage).toHaveBeenCalledOnce(),
    );
  });
  await act(async () => {
    button('Install into current session').click();
    await vi.waitFor(() => expect(client.apply).toHaveBeenCalledOnce());
  });
  expect(onInstalled).not.toHaveBeenCalled();
  expect(
    sessionStorage.getItem('managed-extension-install:scope:workspace:session'),
  ).toContain('apply');
});

// 【補足】公開の応答が失われた（通信断）後にリロードしても、照会（lookupPackageOperation）で公開済みレシートを
// 取り戻し、再アップロードせずに apply まで完了できることを検証。ジャーナルには再現用のダイジェストだけを保存し、
// コマンドなどの元入力は保存しない。
it('restores a publication receipt after reload without repeating the upload or requiring the lost source', async () => {
  const client = api();
  client.previewPackage.mockResolvedValue({ ...inspection, settings: [] });
  client.importPackage.mockRejectedValueOnce(new Error('response lost'));
  await render(client);
  await edit('Name (optional for archives)', 'docs');
  await edit('Executable command', 'node');
  await act(async () => {
    button('Review package').click();
    await vi.waitFor(() =>
      expect(client.previewPackage).toHaveBeenCalledOnce(),
    );
  });
  await act(async () => {
    button('Install into current session').click();
    await vi.waitFor(() => expect(client.importPackage).toHaveBeenCalledOnce());
  });
  const saved = sessionStorage.getItem(
    'managed-extension-install:scope:workspace:session',
  )!;
  expect(saved).toContain('sourceDigest');
  expect(saved).not.toContain('"command"');
  client.lookupPackageOperation.mockResolvedValue(published as never);
  await render(client, 'reloaded');
  await act(async () => {
    button('Retry original request').click();
    await vi.waitFor(() => expect(client.apply).toHaveBeenCalledOnce());
  });
  expect(client.importPackage).toHaveBeenCalledOnce();
  expect(client.apply).toHaveBeenCalledOnce();
  expect(container.textContent).toContain('Installed in the selected session');
});

// 【補足】未完了の別インストールのジャーナルが残っている状態で編集モードを開いても、それを上書き・実行せず、
// 編集を抜けた後に元のジャーナルから同じ冪等キーで「元のリクエストを再試行」できることを検証。
it('preserves an original journal behind an explicit exit from editing', async () => {
  const client = api();
  const original = {
    ...createManagedExtensionInstall(
      {
        workspaceId: 'workspace',
        sessionId: 'session',
        metadata: {
          sourceKind: 'mcp',
          target: { platform: 'linux', arch: 'x64' },
          sourceDigest: 'b'.repeat(64),
          compilerVersion: 1,
        },
        expectedSettingsRevision: 0,
        settingsKeys: [],
      },
      snapshot,
    ),
    stage: 'apply',
    pin,
    applySubmitted: true,
  };
  const key = 'managed-extension-install:scope:workspace:session';
  const stored = JSON.stringify(original);
  sessionStorage.setItem(key, stored);
  const onInstalled = vi.fn();
  const onExitEdit = vi.fn();
  await render(client, 'editor', 'mcp', onInstalled, {
    editing: { extensionId: 'ext_other', inspection },
    onExitEdit,
  });
  expect(container.textContent).toContain(
    'An earlier installation requires recovery',
  );
  expect(container.querySelector('input')).toBeNull();
  expect(client.lookupApplyOperation).not.toHaveBeenCalled();
  expect(client.apply).not.toHaveBeenCalled();
  expect(onInstalled).not.toHaveBeenCalled();
  expect(sessionStorage.getItem(key)).toBe(stored);
  await act(async () => button('cancel').click());
  expect(onExitEdit).toHaveBeenCalledOnce();
  expect(sessionStorage.getItem(key)).toBe(stored);

  await render(client, 'original', 'mcp', onInstalled);
  await act(async () => button('Retry original request').click());
  expect(client.apply).toHaveBeenCalledOnce();
  expect(client.apply.mock.calls[0]?.[2]?.idempotencyKey).toBe(
    original.applyKey,
  );
  expect(onInstalled).toHaveBeenCalledOnce();
  expect(sessionStorage.getItem(key)).toBeNull();
});

// 【補足】レビュー後に入力を変更したらレビュー結果を無効化し、再レビューするまでインストールできないことを検証
// （レビューした内容と実際に公開される内容の食い違いを防ぐ）。
it('invalidates review when the configuration changes', async () => {
  const client = api();
  await render(client);
  await edit('Name (optional for archives)', 'docs');
  await edit('Executable command', 'node');
  await act(async () => {
    button('Review package').click();
    await vi.waitFor(() =>
      expect(client.previewPackage).toHaveBeenCalledOnce(),
    );
  });
  await edit('Executable command', 'different-command');
  expect(button('Install into current session').disabled).toBe(true);
  expect(client.importPackage).not.toHaveBeenCalled();
});

// 【補足】UI の転送方式（streamable-http / sse）が、マネージド側レシピの type（http / sse）に変換されることを検証。
it.each([
  ['streamable-http', 'http'],
  ['sse', 'sse'],
])(
  'serializes the %s form using the %s Managed recipe transport',
  async (transport, wireType) => {
    const source = buildManagedMcpInput({
      name: 'docs',
      serverName: 'docs',
      transport,
      command: '',
      args: '[]',
      url: 'https://mcp.example/mcp',
      environment: '{}',
      headers: '{}',
      secretKeys: [],
    });
    const document = JSON.parse(
      new TextDecoder().decode(await source.arrayBuffer()),
    );
    expect(document.recipe).toEqual({
      url: 'https://mcp.example/mcp',
      headers: {},
      type: wireType,
    });
  },
);

// 【補足】Authorization などの認証ヘッダーには `${TOKEN}` のような宣言済み秘密への参照だけを許し、
// 生の秘密値が混ざっていたら例外にすることを検証（秘密情報がパッケージに埋め込まれるのを防ぐ）。
it('requires known credential headers to contain only the declared secret reference', () => {
  const input = {
    name: 'docs',
    serverName: 'docs',
    transport: 'streamable-http',
    command: '',
    args: '[]',
    url: 'https://mcp.example',
    environment: '{}',
    headers: JSON.stringify({
      Authorization: 'Bearer literal-secret ${TOKEN}',
    }),
    secretKeys: ['TOKEN'],
  };
  expect(() => buildManagedMcpInput(input)).toThrow('Credential headers');
  expect(() =>
    buildManagedMcpInput({
      ...input,
      headers: JSON.stringify({ Authorization: 'Bearer ${TOKEN}' }),
    }),
  ).not.toThrow();
});

// 【補足】スキルの ZIP アーカイブを選んでレビューし、sourceKind: 'skill' としてファイルそのものを公開・インストールすることを検証。
it('installs a reviewed Skill archive through the v1 preparation contract', async () => {
  const client = api();
  client.previewPackage.mockResolvedValue({
    ...inspection,
    manifest: { ...inspection.manifest, name: 'pdf', components: ['skills'] },
    files: ['skills/pdf/SKILL.md', 'skills/pdf/scripts/check.py'],
    fileCount: 2,
    mcpServers: [],
    settings: [],
    skills: [{ name: 'pdf:pdf', description: 'PDF tools' }],
  });
  await render(client, 'skill', 'skill');
  const file = new File(['archive-bytes'], 'pdf.zip', {
    type: 'application/zip',
  });
  const input = container.querySelector<HTMLInputElement>('input[type=file]')!;
  await act(async () => {
    Object.defineProperty(input, 'files', {
      configurable: true,
      value: [file],
    });
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await act(async () => {
    button('Review package').click();
    await vi.waitFor(() =>
      expect(client.previewPackage).toHaveBeenCalledOnce(),
    );
  });
  expect(container.textContent).toContain('skills/pdf/scripts/check.py');
  await act(async () => {
    button('Install into current session').click();
    await vi.waitFor(() => expect(client.apply).toHaveBeenCalledOnce());
  });
  expect(client.importPackage).toHaveBeenCalledWith(
    'workspace',
    undefined,
    expect.objectContaining({ sourceKind: 'skill', compilerVersion: 1 }),
    file,
    expect.any(Object),
  );
  expect(container.textContent).toContain('Installed in the selected session');
});

// 【補足】名前に関係なく認証情報らしいヘッダーには宣言済みプレースホルダーが必要で、
// 環境変数に直接秘密値を書くことも拒否されることを検証。
it.each(['X-Auth-Token', 'X-Custom-Credential'])(
  'requires a declared placeholder for credential headers regardless of name (%s)',
  (header) => {
    const input = {
      name: 'docs',
      serverName: 'docs',
      transport: 'streamable-http',
      command: '',
      args: '[]',
      url: 'https://mcp.example/mcp',
      environment: '{}',
      headers: JSON.stringify({ [header]: 'fixture-private-token' }),
      secretKeys: ['TOKEN'],
    };
    expect(() => buildManagedMcpInput(input)).toThrow('Credential headers');
    expect(() =>
      buildManagedMcpInput({
        ...input,
        headers: JSON.stringify({ [header]: '${TOKEN}' }),
      }),
    ).not.toThrow();
    expect(() =>
      buildManagedMcpInput({
        ...input,
        headers: '{}',
        environment: JSON.stringify({ CUSTOM_TOKEN: 'fixture-private-token' }),
      }),
    ).toThrow('settings placeholders');
  },
);
