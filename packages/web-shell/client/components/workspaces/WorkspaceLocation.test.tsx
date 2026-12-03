// @vitest-environment jsdom
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { I18nProvider } from '../../i18n';
import { rememberWorkspaceHost } from '../../config/workspace-hosts';
import { cleanupReact, mountReact } from '../../test/reactHarness';
import { WorkspaceLocation } from './WorkspaceLocation';

// 【補足】このファイルの役割: ./WorkspaceLocation.tsx のテスト。
// WorkspaceLocation は、今のチャットがどのホスト（ローカル／リモートの daemon）で動いているかを示す小さなチップ。
// client/App.tsx や dialogs/AddWorkspaceDialog.tsx から使われる。複数ホストを使っていない利用者には
// 不要な情報なので、他のホストが既知になるまでは表示しない。各テストは
// localStorage（保存済みホスト）と URL のクエリ（?daemon=）を変えて表示内容を確認する。

// 【補足】テスト後に URL を元に戻すため、開始時の URL を覚えておく（history.replaceState で書き換えるため）。
const ORIGINAL_HREF = window.location.href;

// 【補足】英語ロケールでチップを描画するヘルパー。
function renderChip(node: ReactElement): HTMLElement {
  return mountReact(<I18nProvider language="en">{node}</I18nProvider>);
}

describe('WorkspaceLocation', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  // 【補足】React のアンマウントに加えて URL を元に戻し、?daemon= の書き換えが次のテストに漏れないようにする。
  afterEach(() => {
    cleanupReact();
    window.history.replaceState(null, '', ORIGINAL_HREF);
  });

  // 【補足】保存済みホストがページ自身のオリジンだけなら、チップは表示しない。
  it('stays hidden while every saved host is the page origin', () => {
    rememberWorkspaceHost(window.location.origin, []);
    const container = renderChip(<WorkspaceLocation cwd="/repo" />);
    expect(
      container.querySelector('[data-testid="workspace-location"]'),
    ).toBeNull();
  });

  // 【補足】別ホスト（remote.example）が既知になると、ローカルで動いているチャットには「Local」と表示し、
  // title（ツールチップ）に cwd を含める。
  it('names the local host once another host is known', () => {
    rememberWorkspaceHost('https://remote.example', []);
    const container = renderChip(<WorkspaceLocation cwd="/repo" />);
    const chip = container.querySelector('[data-testid="workspace-location"]');
    expect(chip?.textContent).toBe('Local');
    expect(chip?.getAttribute('title')).toContain('/repo');
  });

  // 【補足】URL の ?daemon= でリモート daemon に接続中（クロスオリジン）なら、保存済みホストが無くても
  // 「Remote · ホスト名:ポート」と表示し、title に完全な URL と cwd を含める。
  it('names the remote host while connected cross-origin', () => {
    window.history.replaceState(
      null,
      '',
      '/?daemon=https://remote.example:4170',
    );
    const container = renderChip(<WorkspaceLocation cwd="/srv/repo" />);
    const chip = container.querySelector('[data-testid="workspace-location"]');
    expect(chip?.textContent).toBe('Remote · remote.example:4170');
    expect(chip?.getAttribute('title')).toContain(
      'https://remote.example:4170',
    );
    expect(chip?.getAttribute('title')).toContain('/srv/repo');
  });

  // 【補足】複数ホストを横断表示するページでは、セッションが属するホスト（hostOrigin prop、ここでは b）が
  // ページの daemon（a）より優先して表示される。別ホストのセッションを開いたときに誤ったホスト名を出さないため。
  it('names the session host over the page daemon on fan-out pages', () => {
    window.history.replaceState(null, '', '/?daemon=https://a.example:4170');
    const container = renderChip(
      <WorkspaceLocation cwd="/srv/repo" hostOrigin="https://b.example:4170" />,
    );
    const chip = container.querySelector('[data-testid="workspace-location"]');
    expect(chip?.textContent).toBe('Remote · b.example:4170');
    expect(chip?.getAttribute('title')).toContain('https://b.example:4170');
    expect(chip?.getAttribute('title')).toContain('/srv/repo');
  });
});
