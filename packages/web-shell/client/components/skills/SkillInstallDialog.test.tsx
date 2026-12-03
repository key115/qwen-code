// @vitest-environment jsdom

import { act, type ComponentProps } from 'react';
import { DaemonSkillInstallError } from '@qwen-code/sdk/daemon';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import { SkillInstallDialog } from './SkillInstallDialog';

// 【補足】このファイルの役割: スキルのインストールダイアログ（./SkillInstallDialog.tsx）のテスト。
// ダイアログは SkillsManagerPage.tsx から開かれ、GitHub URL / フォルダー / ZIP からスキルを導入する。
// 送信方式は 2 系統あり、両方を検証する:
// - 新方式（props.archive あり = デーモンが ZIP のバイナリ直接アップロードに対応）:
//   File をそのまま archive.install() に渡す。通信断・タイムアウトで結果が不明なときは attemptId
//   （試行 ID）で archive.lookup() し、実際にインストールされたか確認する。成功時は archive.committed()。
// - 旧方式（archive なし = 古いデーモン）: ZIP を base64 にして onInstall() に渡す（サイズ上限あり）。
// 後半の describe は、デーモンが返すエラーコードごとに利用者向けの対処法（hint）を表示できるかを検証する。

// 【補足】共通のテスト土台:
// - onInstall / onOpenChange: 旧方式のインストール処理とダイアログ開閉通知のモック（各テスト前にリセット）
// - renderDialog: ダイアログを開いた状態で描画し、スキル名 'demo' と GitHub URL を入力欄に入れる
// - submit: 「Upload」（中国語なら「上传」）ボタンを押す
// - rejectWith: 旧方式の onInstall を、デーモンの HTTP エラー本文（body.code / body.error）付きで失敗させる
// - selectZip: ZIP タブに切り替え、指定サイズの ZIP ファイルを選択した状態にする

let container: HTMLDivElement;
let root: Root;
const onInstall = vi.fn();
const onOpenChange = vi.fn();

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  onInstall.mockReset();
  onOpenChange.mockReset();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

// 【補足】React が管理する <input> は、value を直接代入しても React の内部状態に反映されない。
// そのため HTMLInputElement.prototype の value の setter（ネイティブ実装）を直接呼んでから
// input イベントを発火させ、ユーザーの入力と同じ扱いにさせている（React テストでよく使う手法）。
async function renderDialog(
  language: WebShellLanguage = 'en',
  archive?: ComponentProps<typeof SkillInstallDialog>['archive'],
) {
  await act(async () => {
    root.render(
      <I18nProvider language={language}>
        <SkillInstallDialog
          open
          onOpenChange={onOpenChange}
          onInstall={onInstall}
          archive={archive}
        />
      </I18nProvider>,
    );
  });
  const inputs = document.querySelectorAll('input');
  await act(async () => {
    for (const [index, value] of [
      'demo',
      'https://github.com/example/skills/blob/main/demo/SKILL.md',
    ].entries()) {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(inputs[index], value);
      inputs[index].dispatchEvent(new Event('input', { bubbles: true }));
    }
  });
}

async function submit(language: WebShellLanguage = 'en') {
  const button = Array.from(document.querySelectorAll('button')).find(
    (item) =>
      item.textContent?.trim() === (language === 'zh-CN' ? '上传' : 'Upload'),
  );
  expect(button).toBeDefined();
  await act(async () => button!.click());
}

function rejectWith(code: string, detail: string) {
  onInstall.mockRejectedValueOnce(
    Object.assign(new Error('Skill request failed'), {
      body: { code, error: detail },
    }),
  );
}

const frontmatterError =
  'Failed to parse skill file: Invalid format: missing YAML frontmatter';

// 【補足】ZIP の選択を再現する。Radix の Tabs は mousedown でタブを切り替えるため click ではなく mousedown を送る。
// File の size と arrayBuffer は defineProperty で差し替え、巨大ファイルを実際に作らずに大きさを偽装する。
// arrayBuffer をモック（read）にすることで「ファイル内容を読み込んだか」を検証できる
// （新方式やサイズ超過時は読み込まないこと＝メモリを無駄に使わないことが要件）。
async function selectZip(size = 3) {
  const tab = Array.from(document.querySelectorAll('[role="tab"]')).find(
    (tab) => tab.textContent === 'ZIP',
  );
  await act(async () => {
    tab!.dispatchEvent(
      new MouseEvent('mousedown', { bubbles: true, button: 0 }),
    );
  });
  const file = new File(['zip'], 'demo.zip', { type: 'application/zip' });
  Object.defineProperty(file, 'size', { value: size });
  const read = vi.fn(async () => new Uint8Array([1, 2, 3]).buffer);
  Object.defineProperty(file, 'arrayBuffer', { value: read });
  const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
  expect(input).not.toBeNull();
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  await act(async () =>
    input.dispatchEvent(new Event('change', { bubbles: true })),
  );
  return { file, read };
}

describe('native Skill archive dialog', () => {
  // 【補足】新方式用の固定データ:
  // - installed: インストール成功時の結果（スキル名・スコープ・試行 ID・アーカイブの SHA-256）
  // - receipt: lookup() が返す試行記録。state='committed' は「インストール確定済み」
  // - archive(): 新方式 API のモック一式。limits は デーモンが公表する上限（圧縮後・展開後サイズ、
  //   エントリ数、マニフェストサイズ）。install は成功、lookup は committed を返すのが既定。
  //   vi.fn<型>() の型引数で、コンポーネント props の関数型に合わせたモックにしている。
  const attemptId = '87ff2204-4713-49bf-929e-cc46e83ab710';
  const installed = {
    skillName: 'demo',
    scope: 'workspace' as const,
    attemptId,
    archiveSha256: 'a'.repeat(64),
  };
  const receipt = {
    attemptId,
    skillName: 'demo',
    scope: 'workspace' as const,
    workspaceId: 'owner',
    state: 'committed' as const,
    phase: 'cleanup' as const,
    result: installed,
  };
  function archive() {
    return {
      limits: {
        maxSkillArchiveBytes: 50 * 1024 * 1024,
        maxSkillArchiveExpandedBytes: 200 * 1024 * 1024,
        maxSkillArchiveEntries: 4096,
        maxSkillArchiveManifestBytes: 32 * 1024 * 1024,
      },
      install: vi
        .fn<
          NonNullable<
            ComponentProps<typeof SkillInstallDialog>['archive']
          >['install']
        >()
        .mockResolvedValue(installed),
      lookup: vi
        .fn<
          NonNullable<
            ComponentProps<typeof SkillInstallDialog>['archive']
          >['lookup']
        >()
        .mockResolvedValue(receipt),
      committed: vi.fn().mockResolvedValue(undefined),
    };
  }

  // 【補足】新方式の正常系: 読み込まずに元の File オブジェクトをそのまま送り（中断用の AbortSignal 付き）、
  // 旧方式の onInstall は使わない。成功したら committed() を呼んでダイアログを閉じる。
  // 上限の案内文は、GitHub タブでは旧来の「64 MiB total」、ZIP を選ぶと新方式の「200 MiB extracted」
  // （展開後の上限）を表示する（新しい案内は ZIP の入力元に限定）。
  it('sends the original File without reading it and limits new help to the ZIP source', async () => {
    const api = archive();
    await renderDialog('en', api);
    expect(document.body.textContent).toContain('64 MiB total');
    expect(document.body.textContent).not.toContain('200 MiB');
    const { file, read } = await selectZip(20 * 1024 * 1024);
    expect(document.body.textContent).toContain('200 MiB extracted');
    await submit();
    expect(api.install).toHaveBeenCalledWith(
      expect.objectContaining({
        data: file,
        name: 'demo',
        signal: expect.any(AbortSignal),
      }),
      'workspace',
    );
    expect(read).not.toHaveBeenCalled();
    expect(onInstall).not.toHaveBeenCalled();
    expect(api.committed).toHaveBeenCalledWith(installed);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  // 【補足】デーモンが公表する圧縮後上限（10 MiB）を超える ZIP は、送信も読み込みもせずに
  // クライアント側で弾いてエラー表示する（無駄な巨大アップロードを避ける）。
  it('prechecks the advertised native maximum without reading or sending the file', async () => {
    const api = archive();
    api.limits.maxSkillArchiveBytes = 10 * 1024 * 1024;
    await renderDialog('en', api);
    const { read } = await selectZip(12 * 1024 * 1024);
    await submit();
    expect(document.body.textContent).toContain('10 MiB compressed limit');
    expect(api.install).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  // 【補足】旧デーモン（archive なし）では従来どおり base64 で送る（バイト列 [1,2,3] → 'AQID'）。
  // 旧方式の上限（約 7.5 MiB）を超える 8 MiB の ZIP は、読み込む前に「デーモンを更新して」と案内して止める。
  it('keeps base64 for an old daemon and rejects a large ZIP before reading it', async () => {
    await renderDialog();
    const small = await selectZip();
    await submit();
    expect(onInstall).toHaveBeenCalledWith({
      name: 'demo',
      scope: 'workspace',
      source: { type: 'zip', contentBase64: 'AQID' },
    });
    expect(small.read).toHaveBeenCalledOnce();
    await renderDialog();
    const large = await selectZip(8 * 1024 * 1024);
    await submit();
    expect(document.body.textContent).toContain('Upgrade the daemon');
    expect(large.read).not.toHaveBeenCalled();
    expect(onInstall).toHaveBeenCalledOnce();
  });

  // 【補足】インストール中のキャンセル: 中断（abort）すると install は DaemonSkillInstallError で失敗する。
  // キャンセルしてもサーバー側で完了している可能性があるので、結果を 1 回だけ照会（lookup）する。
  // 結果不明（undefined）なら「確認できなかった」と表示し、利用者が「Check result」で手動照会する。
  // その間 install を再送しない（二重インストール防止）。2 回目の照会で committed が返れば閉じる。
  it('cancels, queries once independently, then checks manually without resending', async () => {
    const api = archive();
    api.lookup.mockResolvedValueOnce(undefined);
    api.install.mockImplementationOnce(
      (request) =>
        new Promise((_resolve, reject) =>
          request.signal?.addEventListener(
            'abort',
            () =>
              reject(
                new DaemonSkillInstallError(attemptId, request.signal?.reason),
              ),
            { once: true },
          ),
        ),
    );
    await renderDialog('en', api);
    await selectZip();
    await submit();
    expect(onOpenChange).not.toHaveBeenCalled();
    const cancel = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent === 'Cancel installation',
    )!;
    expect(cancel.disabled).toBe(false);
    await act(async () => cancel.click());
    expect(api.lookup).toHaveBeenCalledExactlyOnceWith('workspace', attemptId);
    expect(document.body.textContent).toContain('could not be confirmed');
    const check = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent === 'Check result',
    )!;
    await act(async () => check.click());
    expect(api.lookup).toHaveBeenCalledTimes(2);
    expect(api.install).toHaveBeenCalledOnce();
    expect(onInstall).not.toHaveBeenCalled();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  // 【補足】結果待ち（state='running'）の最中に親が新しい archive API を props で渡してきても、
  // 照会や committed は「その試行を始めた元の API（owner）」に対して行うこと。
  // 別インスタンスに照会すると、試行の記録先が異なり結果を正しく確認できないため。
  it('keeps the original owner callbacks after props change while the result is pending', async () => {
    const original = archive();
    original.install.mockRejectedValueOnce(
      new DaemonSkillInstallError(attemptId, new TypeError('disconnected')),
    );
    original.lookup.mockResolvedValueOnce({ ...receipt, state: 'running' });
    await renderDialog('en', original);
    await selectZip();
    await submit();
    expect(document.body.textContent).toContain('still running');
    const next = archive();
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <SkillInstallDialog
            open
            onOpenChange={onOpenChange}
            onInstall={onInstall}
            archive={next}
          />
        </I18nProvider>,
      ),
    );
    const check = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent === 'Check result',
    )!;
    await act(async () => check.click());
    expect(original.lookup).toHaveBeenCalledTimes(2);
    expect(original.committed).toHaveBeenCalledWith(installed);
    expect(next.lookup).not.toHaveBeenCalled();
    expect(next.committed).not.toHaveBeenCalled();
    expect(original.install).toHaveBeenCalledOnce();
  });

  // 【補足】結果不明の試行が残ったまま、閉じるボタンまたは Esc でダイアログを閉じ → 再度開いた場合でも、
  // 保留中の試行と元の API（owner）が保持されること。再オープン後は Upload が無効（新規送信させない）で、
  // 「Check result」で元の API に照会して完了できる。新しい API は一切呼ばれない。
  it.each(['button', 'escape'])(
    'preserves a pending attempt and its owner after closing with %s and reopening',
    async (closeMethod) => {
      const original = archive();
      original.install.mockRejectedValueOnce(
        new DaemonSkillInstallError(attemptId, new TypeError('disconnected')),
      );
      original.lookup.mockResolvedValueOnce(undefined);
      await renderDialog('en', original);
      await selectZip();
      await submit();
      await act(async () => {
        if (closeMethod === 'escape') {
          document.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
          );
        } else {
          Array.from(document.querySelectorAll('button'))
            .find((button) => button.textContent?.trim() === 'close')!
            .click();
        }
      });
      expect(onOpenChange).toHaveBeenCalledWith(false);
      const next = archive();
      for (const open of [false, true]) {
        await act(async () => {
          root.render(
            <I18nProvider language="en">
              <SkillInstallDialog
                open={open}
                onOpenChange={onOpenChange}
                onInstall={onInstall}
                archive={next}
              />
            </I18nProvider>,
          );
        });
      }
      const buttons = Array.from(document.querySelectorAll('button'));
      expect(
        buttons.find((button) => button.textContent === 'Upload')?.disabled,
      ).toBe(true);
      const check = buttons.find(
        (button) => button.textContent === 'Check result',
      );
      expect(check).toBeDefined();
      await act(async () => check!.click());
      expect(original.lookup).toHaveBeenCalledTimes(2);
      expect(original.committed).toHaveBeenCalledWith(installed);
      expect(original.install).toHaveBeenCalledOnce();
      expect(next.install).not.toHaveBeenCalled();
      expect(next.lookup).not.toHaveBeenCalled();
      expect(next.committed).not.toHaveBeenCalled();
    },
  );

  // 【補足】結果が確認できない（照会しても不明、または照会自体がエラー）場合に、利用者が
  // 「Stop checking」で明示的に確認を打ち切れること。手順と期待:
  // 1. 確認できない間は入力欄・Upload を無効化し、閉じて開き直しても状態（名前 'demo'）を保持する
  // 2. Stop checking を押すと、入力・ZIP 選択・エラー表示をクリアして GitHub タブの初期状態に戻る
  // 3. 「打ち切ってもサーバー側のインストールは取り消されない」「再アップロード前に確認を」と案内する
  // 4. その過程で install の再送・committed・onInstall は一切呼ばれない
  it.each(['unknown', 'lookup error'] as const)(
    'explicitly stops checking an unconfirmable %s result without resending',
    async (outcome) => {
      const api = archive();
      api.install.mockRejectedValueOnce(
        new DaemonSkillInstallError(attemptId, new TypeError('disconnected')),
      );
      if (outcome === 'unknown') {
        api.lookup.mockResolvedValue(undefined);
      } else {
        api.lookup.mockRejectedValue(new Error('Workspace is inaccessible'));
      }
      await renderDialog('en', api);
      await selectZip();
      await submit();
      const findButton = (label: string) =>
        Array.from(document.querySelectorAll('button')).find(
          (button) => button.textContent?.trim() === label,
        );
      expect(document.body.textContent).toContain('could not be confirmed');
      expect(findButton('Upload')?.disabled).toBe(true);
      await act(async () => findButton('Check result')!.click());
      await act(async () => findButton('close')!.click());
      expect(onOpenChange).toHaveBeenCalledWith(false);
      for (const open of [false, true]) {
        await act(async () => {
          root.render(
            <I18nProvider language="en">
              <SkillInstallDialog
                open={open}
                onOpenChange={onOpenChange}
                onInstall={onInstall}
                archive={api}
              />
            </I18nProvider>,
          );
        });
      }
      const name = document.querySelector<HTMLInputElement>(
        'input[placeholder="my-skill"]',
      )!;
      expect(name.value).toBe('demo');
      expect(name.disabled).toBe(true);
      expect(findButton('Upload')?.disabled).toBe(true);
      expect(api.lookup).toHaveBeenCalledTimes(2);
      expect(api.install).toHaveBeenCalledOnce();
      const stop = findButton('Stop checking');
      expect(stop).toBeDefined();
      expect(stop!.disabled).toBe(false);
      await act(async () => stop!.click());

      expect(name.value).toBe('');
      expect(name.disabled).toBe(false);
      expect(findButton('Upload')?.disabled).toBe(false);
      expect(findButton('Check result')).toBeUndefined();
      expect(document.querySelector('input[type="file"]')).toBeNull();
      expect(document.body.textContent).not.toContain('Selected: demo.zip');
      expect(document.body.textContent).not.toContain(
        'This archive was not installed',
      );
      expect(document.body.textContent).toMatch(/does not cancel or undo/i);
      expect(document.body.textContent).toMatch(/verify.*before.*upload/i);
      const github = Array.from(document.querySelectorAll('[role="tab"]')).find(
        (tab) => tab.textContent === 'GitHub',
      );
      expect(github?.getAttribute('data-state')).toBe('active');
      expect(api.install).toHaveBeenCalledOnce();
      expect(api.lookup).toHaveBeenCalledTimes(2);
      expect(api.committed).not.toHaveBeenCalled();
      expect(onInstall).not.toHaveBeenCalled();
    },
  );

  // 【補足】照会（lookup）の通信中は「Stop checking」を無効化する（照会中に状態を消すと結果と食い違うため）。
  // finishLookup で保留中の Promise を任意のタイミングで解決し、完了後に有効化されることを確認する。
  it('disables Stop checking while a result lookup is in flight', async () => {
    const api = archive();
    api.install.mockRejectedValueOnce(
      new DaemonSkillInstallError(attemptId, new TypeError('disconnected')),
    );
    let finishLookup!: (value: undefined) => void;
    api.lookup.mockReturnValueOnce(
      new Promise((resolve) => {
        finishLookup = resolve;
      }),
    );
    await renderDialog('en', api);
    await selectZip();
    await submit();
    const stop = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent === 'Stop checking',
    );
    expect(stop).toBeDefined();
    expect(stop!.disabled).toBe(true);
    await act(async () => stop!.click());
    expect(api.lookup).toHaveBeenCalledOnce();
    expect(api.install).toHaveBeenCalledOnce();
    await act(async () => finishLookup(undefined));
    expect(stop!.disabled).toBe(false);
    expect(document.body.textContent).toContain('could not be confirmed');
  });

  // 【補足】タイムアウト後の照会で「確定しなかった（not_committed）」または「復旧が必要（recovery_required）」
  // と確定した場合は、その原因を表示して再試行しない。recovery_required ではサーバー側に残された
  // バックアップのパス（retainedPaths）を表示し、利用者が手動で復旧できるようにする。ダイアログは閉じない。
  it.each(['not_committed', 'recovery_required'] as const)(
    'shows a confirmed %s outcome without retrying',
    async (state) => {
      const api = archive();
      api.install.mockRejectedValueOnce(
        new DaemonSkillInstallError(
          attemptId,
          new DOMException('timeout', 'TimeoutError'),
        ),
      );
      api.lookup.mockResolvedValueOnce({
        ...receipt,
        state,
        error: {
          code: 'failed',
          message: 'specific cause',
          retainedPaths:
            state === 'recovery_required'
              ? ['/daemon/.backup-kept']
              : undefined,
        },
      });
      await renderDialog('en', api);
      await selectZip();
      await submit();
      expect(document.body.textContent).toContain('specific cause');
      expect(document.body.textContent).toContain(
        state === 'recovery_required'
          ? '/daemon/.backup-kept'
          : 'This archive was not installed',
      );
      expect(api.install).toHaveBeenCalledOnce();
      expect(api.lookup).toHaveBeenCalledOnce();
      expect(api.committed).not.toHaveBeenCalled();
      expect(onOpenChange).not.toHaveBeenCalled();
    },
  );

  // 【補足】インストール自体は成功し、クライアント側の後処理（committed: 実行環境への反映）だけ失敗した場合、
  // 「インストール失敗」と誤分類して照会や再送をせず、「反映に失敗した」とだけ表示する。
  it('does not reclassify a committed installation when client activation fails', async () => {
    const api = archive();
    api.committed.mockRejectedValueOnce(new Error('runtime unavailable'));
    await renderDialog('en', api);
    await selectZip();
    await submit();
    expect(document.body.textContent).toContain(
      'runtime activation failed: runtime unavailable',
    );
    expect(api.lookup).not.toHaveBeenCalled();
    expect(api.install).toHaveBeenCalledOnce();
  });
});

// 【補足】旧方式（onInstall）でデーモンがエラーを返したときの診断表示のテスト。
// サーバーの詳細メッセージ（detail）をそのまま残しつつ、エラーコードに応じた対処法（hint）を添えること。
describe('SkillInstallDialog failure diagnostics', () => {
  // 【補足】SKILL.md 先頭の YAML フロントマター（--- で囲んだメタ情報）が無い・読めない場合、
  // 「1 行目を --- で始める（先頭の空行を消す）」修正案内を英語・中国語の両方で表示する。
  it.each([
    ['en', 'first line of SKILL.md (remove any leading blank lines)'],
    ['zh-CN', 'SKILL.md 第一行直接以 --- 开始（删除前面的空行）'],
  ] as const)(
    'shows frontmatter repair guidance in %s',
    async (language, hint) => {
      rejectWith('invalid_skill_manifest', frontmatterError);
      await renderDialog(language);
      await submit(language);

      const alert = document.querySelector('[role="alert"]');
      expect(alert?.textContent).toContain(frontmatterError);
      expect(alert?.textContent).toContain(hint);
      expect(onOpenChange).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      'invalid_skill_manifest',
      'Missing "name" in frontmatter',
      'correct the field',
    ],
    [
      'invalid_skill_manifest',
      'Missing "description" in frontmatter',
      'correct the field',
    ],
    [
      'invalid_skill_manifest',
      '"allowedTools" must be an array',
      'correct the field',
    ],
    ['invalid_skill_manifest', '"model" must be a string', 'correct the field'],
    [
      'invalid_skill_manifest',
      '"paths" must be an array of glob patterns',
      'correct the field',
    ],
    [
      'skill_name_mismatch',
      'Skill name "authored" does not match requested name "demo"',
      'Make the entered skill name match',
    ],
    ['invalid_skill_name', 'Invalid skill name', 'ASCII letters'],
    [
      'invalid_skill_package',
      'Duplicate skill file path: scripts/run.sh',
      'Correct the reported file or package structure',
    ],
    [
      'skill_manifest_missing',
      'Skill package must contain a root SKILL.md',
      'at its root',
    ],
    [
      'unsafe_skill_path',
      'Refusing to replace an unsafe Skill path',
      'instead of symbolic links',
    ],
    [
      'github_skill_download_failed',
      'GitHub request failed (HTTP 503)',
      'Check the URL or authentication',
    ],
    [
      'skill_package_too_large',
      'Skill package exceeds the allowed size',
      '32 MiB per file or 64 MiB total',
    ],
    [
      'skill_too_many_files',
      'Skill package has too many files (max 2000)',
      'The skill package has too many files',
    ],
  ])('retains %s details: %s', async (code, detail, hint) => {
    // 【補足】[エラーコード, サーバーの詳細, 期待する対処法の一部] の表で、各コードの案内を網羅的に確認する。
    rejectWith(code, detail);
    await renderDialog();
    await submit();

    const alert = document.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain(detail);
    expect(alert?.textContent).toContain(hint);
  });

  // 【補足】詳細文に 'missing YAML frontmatter' という文字列がたまたま含まれていても（名前の値として）、
  // フロントマター欠落と誤判定せず、フィールド修正の案内を出すこと。文字列の部分一致判定の誤爆防止。
  it('does not mistake an invalid name for a missing frontmatter block', async () => {
    rejectWith(
      'invalid_skill_manifest',
      'Failed to parse skill file: "name" must match the allowed pattern; got "missing YAML frontmatter"',
    );
    await renderDialog();
    await submit();
    const text = document.querySelector('[role="alert"]')?.textContent;
    expect(text).toContain('correct the field');
    expect(text).not.toContain('remove any leading blank lines');
  });

  // 【補足】サーバーの詳細に HTML が含まれていても、HTML として解釈せずプレーンテキストで表示する
  // （XSS: 悪意あるスクリプト注入の防止）。<img> 要素が生成されていないことで確認する。
  it('renders server details as plain text', async () => {
    const detail = 'Invalid name: <img src=x onerror="alert(1)">';
    rejectWith('invalid_skill_manifest', detail);
    await renderDialog();
    await submit();

    const alert = document.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain(detail);
    expect(alert?.querySelector('img')).toBeNull();
  });

  // 【補足】失敗時は入力内容を消さずに残し（修正して再送できるように）、同じ内容で再送して成功したら
  // ダイアログを閉じてエラー表示も消えること。mockRejectedValueOnce → mockResolvedValueOnce で 1 回目失敗・2 回目成功を再現。
  it('preserves inputs on failure and closes after a successful retry', async () => {
    rejectWith('invalid_skill_manifest', frontmatterError);
    onInstall.mockResolvedValueOnce(undefined);
    await renderDialog();
    await submit();
    const request = {
      name: 'demo',
      scope: 'workspace',
      source: {
        type: 'github',
        url: 'https://github.com/example/skills/blob/main/demo/SKILL.md',
      },
    };
    expect(onInstall).toHaveBeenNthCalledWith(1, request);
    expect(document.querySelectorAll('input')[0].value).toBe('demo');
    expect(document.querySelectorAll('input')[1].value).toBe(
      request.source.url,
    );
    expect(onOpenChange).not.toHaveBeenCalled();

    await submit();
    expect(onInstall).toHaveBeenNthCalledWith(2, request);
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(document.querySelector('[role="alert"]')).toBeNull();
  });

  // 【補足】未知のエラー（コードなし）はメッセージをそのまま表示する。また、スキル名を空にして送信すると
  // サーバーに送らずにクライアント側の入力チェック（「Enter the skill name.」）で止まること。
  it('preserves unknown errors and local validation feedback', async () => {
    onInstall.mockRejectedValueOnce(new Error('Connection interrupted'));
    await renderDialog();
    await submit();
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(
      'Connection interrupted',
    );

    await act(async () => {
      const name = document.querySelector('input')!;
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(name, '');
      name.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await submit();
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(
      'Enter the skill name.',
    );
    expect(onInstall).toHaveBeenCalledTimes(1);
  });
});
