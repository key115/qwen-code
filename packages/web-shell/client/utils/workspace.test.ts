/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type {
  DaemonCapabilities,
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import {
  disambiguateWorkspaceLabels,
  hasMultipleWorkspaces,
  isAgentCollaborationEnabledForWorkspace,
  isNonPrimaryWorkspaceSession,
  mergeSessionsById,
  workspaceBasename,
  workspaceLabel,
  workspaceLabelForCwd,
} from './workspace';

// 【補足】このファイルの役割: utils/workspace.ts（マルチワークスペース関連の小さなヘルパー群）の単体テスト。
// Web Shell は 1 つのデーモン（qwen serve）に複数のワークスペース（作業ディレクトリ）を登録でき、
// デーモンは接続時に capabilities（機能一覧と workspaces 配列）を返す。ここで検証する関数は、
// その情報からラベル表示・セッション一覧の結合・機能の有効判定などを行い、サイドバーやペインの表示に使われる。

// 【補足】テスト用ヘルパー群。caps(): 最小限の DaemonCapabilities を作る（workspaces を渡したときだけ付与）。
// `as unknown as T` は、型が合わないオブジェクトを強制的に T とみなす二段階のキャスト（テスト用の手抜き）。
// ws(): 主でない（primary: false）信頼済みワークスペース。session(): セッション概要。
function caps(workspaces?: DaemonWorkspaceCapability[]): DaemonCapabilities {
  return {
    v: 1,
    mode: 'native',
    features: [],
    modelServices: [],
    ...(workspaces ? { workspaces } : {}),
  } as unknown as DaemonCapabilities;
}

function ws(cwd: string): DaemonWorkspaceCapability {
  return { id: cwd, cwd, primary: false, trusted: true };
}

function session(id: string, cwd: string): DaemonSessionSummary {
  return { sessionId: id, workspaceCwd: cwd };
}

describe('workspaceBasename', () => {
  // 【補足】パスの最後の要素（ディレクトリ名）を返す。末尾スラッシュや Windows の `\` 区切りにも対応する。
  it('returns the last path segment', () => {
    expect(workspaceBasename('/home/me/projects/api')).toBe('api');
    expect(workspaceBasename('/home/me/projects/api/')).toBe('api');
    expect(workspaceBasename('C:\\Users\\me\\web')).toBe('web');
  });

  // 【補足】ルート `/` や空文字のように要素がない場合は、空ラベルにならないよう元の文字列をそのまま返す。
  it('falls back to the whole string when there are no segments', () => {
    expect(workspaceBasename('/')).toBe('/');
    expect(workspaceBasename('')).toBe('');
  });
});

// 【補足】エージェント協調（agent collaboration）機能がワークスペースで有効かの判定。条件は:
// 1. デーモンの features に 'agent_collaboration_v1' がなければ常に無効（ワークスペース側の設定より優先）。
// 2. どのワークスペースも agentCollaborationEnabled を持たない旧デーモンなら、グローバルに有効とみなす（後方互換）。
// 3. そうでなければワークスペースごとのオプトイン値に従う。
describe('isAgentCollaborationEnabledForWorkspace', () => {
  // 【補足】ワークスペースが有効を宣言していても、デーモン全体の機能タグがなければ無効（条件 1）。
  it('stays off without the collaboration capability', () => {
    const capabilities = caps([
      { ...ws('/workspace'), agentCollaborationEnabled: true },
    ]);

    expect(
      isAgentCollaborationEnabledForWorkspace(capabilities, '/workspace'),
    ).toBe(false);
  });

  // 【補足】features 配列自体がない（古い/不完全な応答）場合も、例外を出さず無効と判定する。
  it('stays off when the daemon omits the feature list', () => {
    const capabilities = {
      v: 1,
      mode: 'native',
      modelServices: [],
      workspaces: [ws('/workspace')],
    } as unknown as DaemonCapabilities;

    expect(
      isAgentCollaborationEnabledForWorkspace(capabilities, '/workspace'),
    ).toBe(false);
  });

  // 【補足】機能タグがあり、ワークスペースごとの値が提供されていればそれに従う（条件 3）。
  it('uses the per-workspace opt-in when the daemon advertises it', () => {
    const capabilities = caps([
      { ...ws('/enabled'), agentCollaborationEnabled: true },
      { ...ws('/disabled'), agentCollaborationEnabled: false },
    ]);
    capabilities.features = ['agent_collaboration_v1'];

    expect(
      isAgentCollaborationEnabledForWorkspace(capabilities, '/enabled'),
    ).toBe(true);
    expect(
      isAgentCollaborationEnabledForWorkspace(capabilities, '/disabled'),
    ).toBe(false);
  });

  // 【補足】機能タグはあるがワークスペースごとの値がない旧デーモンでは有効とみなす（条件 2）。
  it('keeps compatibility with daemons that only advertise the global tag', () => {
    const capabilities = caps([ws('/workspace')]);
    capabilities.features = ['agent_collaboration_v1'];

    expect(
      isAgentCollaborationEnabledForWorkspace(capabilities, '/workspace'),
    ).toBe(true);
  });
});

describe('workspaceLabel', () => {
  // 【補足】SSH 経由のワークスペースは `ホスト[:ポート]:ディレクトリ` 形式のラベルになり、ポートが違えば別ラベルになる。
  // displayName（ユーザーが付けた表示名）があればそれが最優先。
  it('distinguishes SSH connections with different ports', () => {
    const ssh = { host: 'alice@build-box', directory: '/srv/project' };
    expect(workspaceLabel({ cwd: '/anchor', ssh })).toBe(
      'alice@build-box:/srv/project',
    );
    expect(
      workspaceLabel({ cwd: '/anchor', ssh: { ...ssh, port: 2222 } }),
    ).toBe('alice@build-box:2222:/srv/project');
    expect(
      workspaceLabel({ cwd: '/anchor', ssh, displayName: 'Production' }),
    ).toBe('Production');
  });

  // 【補足】表示名がなければ cwd のディレクトリ名をラベルにする。
  it('prefers a display name and falls back to the cwd basename', () => {
    expect(
      workspaceLabel({ cwd: '/work/payments', displayName: 'Payments API' }),
    ).toBe('Payments API');
    expect(workspaceLabel({ cwd: '/work/payments' })).toBe('payments');
  });

  // 【補足】cwd から登録済みワークスペースの表示名を引き、未登録ならディレクトリ名にフォールバックする。
  it('looks up a display name by cwd and falls back when unregistered', () => {
    const workspaces = [{ cwd: '/work/payments', displayName: 'Payments API' }];
    expect(workspaceLabelForCwd('/work/payments', workspaces)).toBe(
      'Payments API',
    );
    expect(workspaceLabelForCwd('/work/web', workspaces)).toBe('web');
  });
});

describe('hasMultipleWorkspaces', () => {
  // 【補足】ワークスペースが 0〜1 個ならマルチワークスペース用の UI（色分け・ラベル等）は不要なので false。
  it('is false without a workspaces list or with a single entry', () => {
    expect(hasMultipleWorkspaces(undefined)).toBe(false);
    expect(hasMultipleWorkspaces(caps())).toBe(false);
    expect(hasMultipleWorkspaces(caps([ws('/w')]))).toBe(false);
  });

  it('is true with more than one workspace', () => {
    expect(hasMultipleWorkspaces(caps([ws('/w'), ws('/b')]))).toBe(true);
  });
});

describe('isNonPrimaryWorkspaceSession', () => {
  // 【補足】セッションの cwd と主ワークスペースの cwd が両方分かっていて、かつ異なる場合だけ「主以外のワークスペースのセッション」。
  // 片方でも不明なら誤判定を避けて false にする。
  it('is true only when both cwds are known and differ', () => {
    expect(isNonPrimaryWorkspaceSession('/b', '/w')).toBe(true);
    expect(isNonPrimaryWorkspaceSession('/w', '/w')).toBe(false);
    expect(isNonPrimaryWorkspaceSession(undefined, '/w')).toBe(false);
    expect(isNonPrimaryWorkspaceSession('/b', undefined)).toBe(false);
  });
});

// 【補足】主ワークスペースのセッション一覧に、他ワークスペースのセッションを sessionId で重複排除しつつ結合する。
describe('mergeSessionsById', () => {
  // 【補足】追加分がなければ同じ配列参照をそのまま返す（toBe は参照の同一性を比較）。
  // 参照が変わらないと React の再描画やメモ化（useMemo）が無駄に走らずに済む。
  it('returns the primary list unchanged (same ref) when there are no others', () => {
    const primary = [session('a', '/w')];
    expect(mergeSessionsById(primary, [])).toBe(primary);
  });

  // 【補足】他ワークスペースのセッションは主の後ろに追加される。
  it('appends other-workspace sessions', () => {
    const merged = mergeSessionsById(
      [session('a', '/w')],
      [session('b', '/b')],
    );
    expect(merged.map((s) => s.sessionId)).toEqual(['a', 'b']);
  });

  it('returns only other-workspace sessions when the primary list is empty', () => {
    // The primary workspace may have no live sessions while a non-primary one
    // does — the early same-ref return is skipped and every other is inserted.
    // 主ワークスペースに稼働中セッションがなく、主以外にはある場合がある —
    // そのときは同一参照を返す早期リターンを通らず、他のセッションがすべて追加される。
    const merged = mergeSessionsById([], [session('b', '/b')]);
    expect(merged.map((s) => s.sessionId)).toEqual(['b']);
  });

  // 【補足】同じ sessionId が両方にあれば主側のエントリを残す。
  it('keeps the primary entry on an id collision', () => {
    const merged = mergeSessionsById(
      [session('a', '/w')],
      [session('a', '/b')],
    );
    expect(merged).toHaveLength(1);
    expect(merged[0].workspaceCwd).toBe('/w');
  });
});

describe('disambiguateWorkspaceLabels', () => {
  // 【補足】ラベルが重複したもの（同名ディレクトリ qwen-code が 2 つ）だけ、親ディレクトリ名を括弧で付けて区別する。
  // 重複しないラベルはそのまま。
  it('suffixes the parent directory only on colliding labels', () => {
    const entries = [
      { label: 'qwen-code', cwd: '/home/admin/jinjing.zzj/qwen-code' },
      { label: 'qwen-code', cwd: '/home/admin/jinjing/QwenLM/qwen-code' },
      { label: 'yiliang.skill', cwd: '/x/y/yiliang.skill' },
    ];
    expect(
      disambiguateWorkspaceLabels(entries).map((entry) => entry.label),
    ).toEqual([
      'qwen-code (jinjing.zzj)',
      'qwen-code (QwenLM)',
      'yiliang.skill',
    ]);
  });

  // 【補足】一意なラベルや、親ディレクトリを持たない cwd（'bare'）は、重複していても付けるものがないのでそのまま残す。
  it('keeps bare labels when every label is unique or has no parent segment', () => {
    const entries = [
      { label: 'a', cwd: '/x/a' },
      { label: 'bare', cwd: 'bare' },
      { label: 'bare', cwd: 'bare' },
    ];
    expect(
      disambiguateWorkspaceLabels(entries).map((entry) => entry.label),
    ).toEqual(['a', 'bare', 'bare']);
  });
});
