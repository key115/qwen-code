import { describe, expect, it } from 'vitest';
import type {
  DaemonCapabilities,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { resolveArtifactWorkspaceOwner } from './useArtifactWorkspaceTarget';

// 【補足】このファイルの役割: resolveArtifactWorkspaceOwner()（実体は artifact-workspace-target.ts）のテスト。
// 成果物（artifact）パネルが操作対象のファイルを「どのワークスペース（daemon が管理する作業ディレクトリ）」に
// 属するものとして扱うかを、daemon の capabilities（機能・ワークスペース一覧）から決める関数。
// 誤ったワークスペースのファイルを読み書きしないよう、曖昧・未信頼な場合は undefined を返して
// 「安全側に失敗（fail closed）」し、主ワークスペースへ黙ってフォールバックしないことが重要。

// 【補足】テスト用の capabilities を組み立てるヘルパー。workspaces を省略すると、ワークスペース一覧を
// 広告しない旧形式の daemon を模倣する（`...(cond ? {...} : {})` は条件付きでプロパティを足す書き方）。

function capabilities(
  workspaces?: DaemonWorkspaceCapability[],
): DaemonCapabilities {
  return {
    v: 1,
    mode: 'http-bridge',
    features: [],
    modelServices: [],
    workspaceCwd: '/primary',
    ...(workspaces ? { workspaces } : {}),
  };
}

const primary: DaemonWorkspaceCapability = {
  id: 'primary-id',
  cwd: '/primary',
  primary: true,
  trusted: true,
};
const secondary: DaemonWorkspaceCapability = {
  id: 'secondary-id',
  cwd: '/secondary',
  primary: false,
  trusted: true,
};

describe('resolveArtifactWorkspaceOwner', () => {
  // 【補足】cwd が一致し信頼済みのエントリが 1 件だけあれば、その id・primary 情報が返ることを確認する。
  it('resolves one exact trusted workspace owner', () => {
    expect(
      resolveArtifactWorkspaceOwner(
        capabilities([primary, secondary]),
        '/secondary',
      ),
    ).toMatchObject({
      cwd: '/secondary',
      id: 'secondary-id',
      primary: false,
    });
  });

  // 【補足】workspaces を持たない旧 daemon では、主 cwd と完全一致する場合だけ主ワークスペースとして解決し、
  // それ以外の cwd は undefined になることを確認する。
  it('supports only an exact primary match for legacy capabilities', () => {
    expect(
      resolveArtifactWorkspaceOwner(capabilities(), '/primary'),
    ).toMatchObject({ cwd: '/primary', primary: true });
    expect(
      resolveArtifactWorkspaceOwner(capabilities(), '/secondary'),
    ).toBeUndefined();
  });

  // 【補足】it.each によるパラメータ化テスト（$name はテスト名に埋め込まれる）。未知の cwd、空の一覧、
  // 未信頼、空 id、cwd 重複、id 重複、primary フラグの矛盾といった曖昧・危険な状態では、
  // すべて undefined（解決しない）になることを確認する。
  it.each([
    {
      name: 'unknown cwd',
      caps: capabilities([primary, secondary]),
      cwd: '/unknown',
    },
    {
      name: 'explicit empty workspace list',
      caps: capabilities([]),
      cwd: '/primary',
    },
    {
      name: 'untrusted owner',
      caps: capabilities([primary, { ...secondary, trusted: false }]),
      cwd: '/secondary',
    },
    {
      name: 'empty owner id',
      caps: capabilities([primary, { ...secondary, id: '' }]),
      cwd: '/secondary',
    },
    {
      name: 'duplicate cwd',
      caps: capabilities([
        primary,
        secondary,
        { ...secondary, id: 'other-id' },
      ]),
      cwd: '/secondary',
    },
    {
      name: 'duplicate id',
      caps: capabilities([primary, secondary, { ...secondary, cwd: '/other' }]),
      cwd: '/secondary',
    },
    {
      name: 'inconsistent primary marker',
      caps: capabilities([primary, { ...secondary, primary: true }]),
      cwd: '/secondary',
    },
  ])('fails closed for $name', ({ caps, cwd }) => {
    expect(resolveArtifactWorkspaceOwner(caps, cwd)).toBeUndefined();
  });
});
