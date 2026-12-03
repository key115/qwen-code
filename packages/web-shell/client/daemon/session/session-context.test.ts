/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type {
  DaemonSession,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import {
  getDaemonErrorCode,
  getStandaloneConnectionState,
  isDaemonErrorExplicitlyNonRetryable,
  isStandaloneDaemonSession,
  resolveActionSessionContext,
  resolveLiveSessionWorkspaceCwd,
  resolveProviderSessionContext,
  restoreSessionContextMatches,
  sessionContextKey,
} from './session-context.js';

// 【補足】このファイルの役割: session-context.ts（「セッションコンテキスト」＝そのセッションが
// workspace（プロジェクトディレクトリに紐づく通常セッション）/ standalone（プロジェクトに属さない単独セッション）/
// live（daemon 自身が持つ Live ワークスペースのセッション）/ undefined（旧来の legacy）のどれに属するか、
// の解決・比較・判定ヘルパー）のユニットテスト。
// コンテキストを取り違えると、別プロジェクトのディレクトリでセッションを開いたり、信頼されていない
// ワークスペースへルーティングしたりする恐れがあるため、「矛盾・曖昧な入力は例外で止める（fail closed）」
// ことを重点的に検証している。daemon の応答を模したオブジェクトは `as unknown as 型` で型を合わせている
// （不正な形のデータをわざと渡すため。Java のキャストより強引で、実行時の検査は一切しない）。
describe('session context', () => {
  // 【補足】旧来の props（sessionContext 無し + workspaceCwd）からの変換。workspaceCwd が無ければ
  // 第 3 引数の継承 cwd（親の DaemonWorkspaceProvider のプライマリワークスペース）を使う。
  it('normalizes legacy workspace inputs at the provider boundary', () => {
    expect(
      resolveProviderSessionContext(undefined, '/project', '/primary'),
    ).toEqual({ kind: 'workspace', cwd: '/project' });
    expect(
      resolveProviderSessionContext(undefined, undefined, '/primary'),
    ).toEqual({ kind: 'workspace', cwd: '/primary' });
  });

  // 【補足】Windows 形式 'C:\\repo\\' と 'C:/repo' は正規化（バックスラッシュを / に変換、末尾 / 除去）すると同じなので矛盾ではない。
  // 戻り値は明示された sessionContext を加工せずそのまま返す。
  it('accepts matching explicit workspace inputs after path normalization', () => {
    expect(
      resolveProviderSessionContext(
        { kind: 'workspace', cwd: 'C:\\repo\\' },
        'C:/repo',
        '/primary',
      ),
    ).toEqual({ kind: 'workspace', cwd: 'C:\\repo\\' });
  });

  // 【補足】矛盾した props はすべて例外にする:
  //   - workspace なのに cwd が無い
  //   - sessionContext.cwd と workspaceCwd が異なる
  //   - standalone / live なのに workspaceCwd が指定されている
  it('rejects conflicting or workspace-qualified non-workspace contexts', () => {
    expect(() =>
      resolveProviderSessionContext(
        { kind: 'workspace' } as unknown as Parameters<
          typeof resolveProviderSessionContext
        >[0],
        undefined,
        undefined,
      ),
    ).toThrow('Workspace session context requires a cwd');
    expect(() =>
      resolveProviderSessionContext(
        { kind: 'workspace', cwd: '/one' },
        '/two',
        undefined,
      ),
    ).toThrow('sessionContext.cwd conflicts with workspaceCwd');
    expect(() =>
      resolveProviderSessionContext(
        { kind: 'standalone' },
        '/primary',
        undefined,
      ),
    ).toThrow('standalone session context cannot include workspaceCwd');
    expect(() =>
      resolveProviderSessionContext({ kind: 'live' }, '/primary', undefined),
    ).toThrow('live session context cannot include workspaceCwd');
  });

  // 【補足】親から継承した cwd（第 3 引数）は、明示的な standalone 指定と矛盾しない（無視される）。
  // 直接指定の workspaceCwd（第 2 引数）とは扱いが違う点がポイント。
  it('does not treat an inherited workspace as a conflict for explicit non-workspace contexts', () => {
    expect(
      resolveProviderSessionContext(
        { kind: 'standalone' },
        undefined,
        '/primary',
      ),
    ).toEqual({ kind: 'standalone' });
  });

  // 【補足】actions.ts の操作（セッション作成など）で、引数が何も無ければ現在のコンテキスト（第 3 引数）を使い、
  // 引数で workspaceCwd が指定されればそちらを優先して workspace コンテキストにする。
  it('uses the active context only when an action supplies no override', () => {
    expect(
      resolveActionSessionContext(undefined, undefined, {
        kind: 'standalone',
      }),
    ).toEqual({ kind: 'standalone' });
    expect(
      resolveActionSessionContext(undefined, '/project', {
        kind: 'standalone',
      }),
    ).toEqual({ kind: 'workspace', cwd: '/project' });
  });

  // 【補足】context は standalone でも sourceType が 'default' のセッションは standalone とみなさず、
  // standalone 用の接続状態（出力ディレクトリ・作業ディレクトリ）も取り出さない。
  it('rejects standalone-shaped connection state from another source', () => {
    expect(
      getStandaloneConnectionState({
        sourceType: 'default',
        context: { kind: 'standalone' },
        projectlessOutputDirectory: '/output',
        workingDirectory: { state: 'ready' },
      } as unknown as DaemonSession),
    ).toBeUndefined();
  });

  // 【補足】standalone 判定は sourceType === 'standalone' かつ context.kind === 'standalone' の両方が必要。
  // どちらか片方だけ・context 欠落・undefined はすべて false。
  it('identifies standalone sessions by sourceType and context alone', () => {
    expect(isStandaloneDaemonSession(undefined)).toBe(false);
    expect(
      isStandaloneDaemonSession({
        sourceType: 'standalone',
        context: { kind: 'standalone' },
      } as unknown as DaemonSession),
    ).toBe(true);
    expect(
      isStandaloneDaemonSession({
        sourceType: 'standalone',
      } as unknown as DaemonSession),
    ).toBe(false);
    expect(
      isStandaloneDaemonSession({
        sourceType: 'standalone',
        context: { kind: 'workspace' },
      } as unknown as DaemonSession),
    ).toBe(false);
    expect(
      isStandaloneDaemonSession({
        sourceType: 'default',
        context: { kind: 'standalone' },
      } as unknown as DaemonSession),
    ).toBe(false);
  });

  // 【補足】resolveLiveSessionWorkspaceCwd: daemon の /capabilities 応答（workspaces 一覧）から
  // Live セッションを開くディレクトリを特定する。kind: 'live'・trusted・非 primary のエントリが
  // ちょうど 1 つならその cwd を返す。
  it('resolves one uniquely trusted non-primary Live runtime', () => {
    expect(
      resolveLiveSessionWorkspaceCwd({
        v: 1,
        mode: 'native',
        features: ['multi_workspace_sessions'],
        modelServices: [],
        workspaces: [
          {
            id: 'primary',
            cwd: '/project',
            primary: true,
            trusted: true,
          },
          {
            id: 'live',
            cwd: '/conversations',
            primary: false,
            trusted: true,
            kind: 'live',
          },
        ],
      }),
    ).toBe('/conversations');
  });

  it('opens a Live session on a daemon serving a single project', () => {
    // The reported failure: one project workspace, so the daemon withholds
    // `multi_workspace_sessions` (it counts user workspaces and drops the Live
    // entry as internal) while advertising the Live workspace in the same
    // payload. Shape copied from a real 0.24.3 `/capabilities`.
    // 報告された不具合の再現: プロジェクトワークスペースが 1 つだけなので、daemon は
    // `multi_workspace_sessions` 機能フラグを出さない（ユーザーのワークスペースだけを数え、Live エントリは
    // 内部用として除外するため）。一方で同じペイロード内で Live ワークスペースは告知している。
    // 形は実際の 0.24.3 の `/capabilities` 応答からコピーしたもの。
    // 【補足】つまり機能フラグが無くても kind: 'live' のエントリさえあれば Live セッションを開けることの回帰テスト。
    expect(
      resolveLiveSessionWorkspaceCwd({
        v: 1,
        mode: 'native',
        features: ['realtime_voice_web', 'session_load'],
        modelServices: [],
        workspaces: [
          {
            id: 'b3b7ec583d548205',
            cwd: '/Users/me/Desktop/qwen-code',
            primary: true,
            trusted: true,
          },
          {
            id: '6899bd1e20ba5254',
            cwd: '/Users/me/Documents/Qwen Code/Conversations',
            displayName: 'Conversations',
            primary: false,
            trusted: true,
            kind: 'live',
          },
        ],
      }),
    ).toBe('/Users/me/Documents/Qwen Code/Conversations');
  });

  // 【補足】安全側に倒して例外にする（fail closed）ケースの網羅:
  //   - Live エントリが無い（機能フラグの有無にかかわらず）→ 'does not advertise'
  //   - Live エントリが 2 つ → 'multiple'（どちらに繋ぐべきか曖昧）
  //   - trusted: false / id が文字列でない / primary 欠落 / id や cwd が空・欠落 → 'not uniquely trusted'
  //   - 別エントリと正規化後の cwd が同じ（C:\\conversations と C:/conversations/）→ 同じディレクトリを
  //     指す別ワークスペースがあり一意でない
  //   - 別エントリと id が重複 → 一意でない
  //   - features 欠落や workspaces が配列でない壊れた応答 → 'does not advertise'
  // 最後の 1 件だけは成功例: 無関係なエントリの cwd が数値（不正）でも、Live エントリの判定には影響しない。
  // 信頼されていない・曖昧なディレクトリでエージェントを動かすと、意図しないファイル操作につながるため厳格にしている。
  it('fails closed for missing, ambiguous, or untrusted Live runtimes', () => {
    expect(() =>
      resolveLiveSessionWorkspaceCwd({
        v: 1,
        mode: 'native',
        features: [],
        modelServices: [],
        workspaces: [],
      }),
    ).toThrow('does not advertise a Live session runtime');
    expect(() =>
      resolveLiveSessionWorkspaceCwd({
        v: 1,
        mode: 'native',
        features: ['multi_workspace_sessions'],
        modelServices: [],
        workspaces: [],
      }),
    ).toThrow('does not advertise a Live session runtime');
    expect(() =>
      resolveLiveSessionWorkspaceCwd({
        v: 1,
        mode: 'native',
        features: ['multi_workspace_sessions'],
        modelServices: [],
        workspaces: [
          {
            id: 'live-1',
            cwd: '/one',
            primary: false,
            trusted: true,
            kind: 'live',
          },
          {
            id: 'live-2',
            cwd: '/two',
            primary: false,
            trusted: true,
            kind: 'live',
          },
        ],
      }),
    ).toThrow('multiple Live session runtimes');
    expect(() =>
      resolveLiveSessionWorkspaceCwd({
        v: 1,
        mode: 'native',
        features: ['multi_workspace_sessions'],
        modelServices: [],
        workspaces: [
          {
            id: 'live',
            cwd: '/conversations',
            primary: false,
            trusted: false,
            kind: 'live',
          },
        ],
      }),
    ).toThrow('not uniquely trusted');
    expect(() =>
      resolveLiveSessionWorkspaceCwd({
        v: 1,
        mode: 'native',
        features: ['multi_workspace_sessions'],
        modelServices: [],
        workspaces: [
          {
            id: 7,
            cwd: '/conversations',
            primary: false,
            trusted: true,
            kind: 'live',
          } as unknown as DaemonWorkspaceCapability,
        ],
      }),
    ).toThrow('not uniquely trusted');
    expect(() =>
      resolveLiveSessionWorkspaceCwd({
        v: 1,
        mode: 'native',
        features: ['multi_workspace_sessions'],
        modelServices: [],
        workspaces: [
          {
            id: 'live',
            cwd: '/conversations',
            trusted: true,
            kind: 'live',
          } as unknown as DaemonWorkspaceCapability,
        ],
      }),
    ).toThrow('not uniquely trusted');
    expect(() =>
      resolveLiveSessionWorkspaceCwd({
        v: 1,
        mode: 'native',
        features: ['multi_workspace_sessions'],
        modelServices: [],
        workspaces: [
          {
            id: 'live',
            cwd: 'C:\\conversations',
            primary: false,
            trusted: true,
            kind: 'live',
          },
          {
            id: 'other',
            cwd: 'C:/conversations/',
            primary: false,
            trusted: true,
          },
        ],
      }),
    ).toThrow('not uniquely trusted');
    expect(() =>
      resolveLiveSessionWorkspaceCwd({
        v: 1,
        mode: 'native',
        features: ['multi_workspace_sessions'],
        modelServices: [],
        workspaces: [
          {
            id: 'live',
            cwd: '/conversations',
            primary: false,
            trusted: true,
            kind: 'live',
          },
          {
            id: 'live',
            cwd: '/other',
            primary: false,
            trusted: true,
          },
        ],
      }),
    ).toThrow('not uniquely trusted');
    expect(() =>
      resolveLiveSessionWorkspaceCwd({
        v: 1,
        mode: 'native',
        features: ['multi_workspace_sessions'],
        modelServices: [],
        workspaces: [
          {
            id: '',
            cwd: '/conversations',
            primary: false,
            trusted: true,
            kind: 'live',
          },
        ],
      }),
    ).toThrow('not uniquely trusted');
    expect(() =>
      resolveLiveSessionWorkspaceCwd({
        v: 1,
        mode: 'native',
        features: ['multi_workspace_sessions'],
        modelServices: [],
        workspaces: [
          {
            id: 'live',
            cwd: '',
            primary: false,
            trusted: true,
            kind: 'live',
          },
        ],
      }),
    ).toThrow('not uniquely trusted');
    expect(() =>
      resolveLiveSessionWorkspaceCwd({
        v: 1,
        mode: 'native',
        features: ['multi_workspace_sessions'],
        modelServices: [],
        workspaces: [
          {
            id: 'live',
            primary: false,
            trusted: true,
            kind: 'live',
          } as unknown as DaemonWorkspaceCapability,
        ],
      }),
    ).toThrow('not uniquely trusted');
    expect(() =>
      resolveLiveSessionWorkspaceCwd({
        v: 1,
        mode: 'native',
        modelServices: [],
        workspaces: [],
      } as unknown as Parameters<typeof resolveLiveSessionWorkspaceCwd>[0]),
    ).toThrow('does not advertise a Live session runtime');
    expect(() =>
      resolveLiveSessionWorkspaceCwd({
        v: 1,
        mode: 'native',
        features: ['multi_workspace_sessions'],
        modelServices: [],
        workspaces: { live: '/conversations' },
      } as unknown as Parameters<typeof resolveLiveSessionWorkspaceCwd>[0]),
    ).toThrow('does not advertise a Live session runtime');
    expect(
      resolveLiveSessionWorkspaceCwd({
        v: 1,
        mode: 'native',
        features: ['multi_workspace_sessions'],
        modelServices: [],
        workspaces: [
          {
            id: 'live',
            cwd: '/conversations',
            primary: false,
            trusted: true,
            kind: 'live',
          },
          {
            id: 'other',
            cwd: 7,
            primary: false,
            trusted: true,
          } as unknown as DaemonWorkspaceCapability,
        ],
      }),
    ).toBe('/conversations');
  });

  // 【補足】複数ヘルパーのまとめ検証:
  //   - sessionContextKey: workspace は正規化済み cwd 付きキー、standalone は種類名（同一性比較用）
  //   - restoreSessionContextMatches(要求, 実際): セッション復元時にコンテキストが合っているか。
  //     要求が未指定なら workspace は一致、live は不一致。実際が undefined なら standalone 要求とは不一致
  //   - getDaemonErrorCode: エラーの body.code を取り出す（body が無い普通の Error は undefined）
  //   - isDaemonErrorExplicitlyNonRetryable: body.retryable === false と明示された場合だけ true
  it('builds stable keys and reads structured daemon error codes', () => {
    expect(sessionContextKey({ kind: 'workspace', cwd: 'C:\\repo\\' })).toBe(
      'workspace:C:/repo',
    );
    expect(sessionContextKey({ kind: 'standalone' })).toBe('standalone');
    expect(
      restoreSessionContextMatches(undefined, {
        kind: 'workspace',
        cwd: '/primary',
      }),
    ).toBe(true);
    expect(restoreSessionContextMatches(undefined, { kind: 'live' })).toBe(
      false,
    );
    expect(
      restoreSessionContextMatches(
        { kind: 'workspace', cwd: '/same' },
        { kind: 'workspace', cwd: '/same' },
      ),
    ).toBe(true);
    expect(
      restoreSessionContextMatches(
        { kind: 'workspace', cwd: '/one' },
        { kind: 'workspace', cwd: '/two' },
      ),
    ).toBe(false);
    expect(
      restoreSessionContextMatches(
        { kind: 'standalone' },
        { kind: 'standalone' },
      ),
    ).toBe(true);
    expect(
      restoreSessionContextMatches({ kind: 'live' }, { kind: 'live' }),
    ).toBe(true);
    expect(
      restoreSessionContextMatches({ kind: 'standalone' }, undefined),
    ).toBe(false);
    expect(
      getDaemonErrorCode({ body: { code: 'working_directory_missing' } }),
    ).toBe('working_directory_missing');
    expect(getDaemonErrorCode(new Error('no body'))).toBeUndefined();
    expect(
      isDaemonErrorExplicitlyNonRetryable({
        body: { code: 'working_directory_compromised', retryable: false },
      }),
    ).toBe(true);
    expect(
      isDaemonErrorExplicitlyNonRetryable({
        body: { code: 'working_directory_missing', retryable: true },
      }),
    ).toBe(false);
  });

  // 【補足】daemonClientSessionContext: セッションクライアントからコンテキストを逆算する。
  // standalone セッションは workspaceCwd が空文字でも standalone、通常セッションで cwd が空文字なら
  // （空の cwd で workspace コンテキストを作らないよう）undefined になる。
  // 動的 import（await import(...)）で関数を取得しているが、静的 import と同じモジュールを参照する。
  it('resolves standalone and empty-workspace session contexts safely', async () => {
    const { daemonClientSessionContext } = await import('./session-context.js');
    expect(
      daemonClientSessionContext({
        session: {
          sessionId: 'sa-1',
          workspaceCwd: '',
          attached: false,
          sourceType: 'standalone',
          context: { kind: 'standalone' },
        },
        workspaceCwd: '',
      } as unknown as Parameters<typeof daemonClientSessionContext>[0]),
    ).toEqual({ kind: 'standalone' });
    expect(
      daemonClientSessionContext({
        session: {
          sessionId: 'ws-empty',
          workspaceCwd: '',
          attached: false,
        },
        workspaceCwd: '',
      } as unknown as Parameters<typeof daemonClientSessionContext>[0]),
    ).toBeUndefined();
  });
});
