// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readWorkspaceHosts, rememberWorkspaceHost } from './workspace-hosts';

// 【補足】このファイルの役割: ./workspace-hosts.ts のワークスペースホスト一覧（カタログ）の
// 読み書きを検証する。カタログは「接続先 daemon のオリジン → そのホストで開いたワークスペース一覧」
// を localStorage（キー 'qwen-workspace-hosts'）に保存したもので、Web Shell のサイドバー等で
// 複数ホストのワークスペースをまとめて表示するのに使われる。
// 主な観点: 変化が無いときは通知しない、ホストごとに独立して置き換える、
// 保存するのは識別用フィールドだけ（機能情報や認証情報を永続化しない）、壊れた保存値は無視する。

describe('workspace host catalog', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
  });

  // 【補足】同じ内容で再登録しても 'qwen-workspace-hosts' イベントを発火せず、並び順（最近使った順）
  // も変えないことを確認。無駄な通知は購読側の再レンダーや画面のちらつきの原因になる。
  // try/finally でリスナーを必ず外し、他テストへの影響を防いでいる。
  it('does not notify or reorder hosts on an unchanged refresh', () => {
    rememberWorkspaceHost('https://first.example', []);
    rememberWorkspaceHost('https://second.example', []);
    const listener = vi.fn();
    window.addEventListener('qwen-workspace-hosts', listener);
    try {
      rememberWorkspaceHost('https://first.example', []);
      expect(listener).not.toHaveBeenCalled();
      expect(readWorkspaceHosts()[0].origin).toBe('https://first.example');
    } finally {
      window.removeEventListener('qwen-workspace-hosts', listener);
    }
  });

  // 【補足】別ホストに同じパス /repo があっても混同しないこと、そして更新したホスト
  // （remote.example）のワークスペース一覧だけが丸ごと置き換わることを確認する。
  it('keeps identical directory paths on separate hosts and replaces only the refreshed host', () => {
    rememberWorkspaceHost('http://localhost:5273', [
      { id: 'local', cwd: '/repo' },
    ]);
    rememberWorkspaceHost('https://remote.example', [
      { id: 'remote', cwd: '/repo' },
    ]);
    rememberWorkspaceHost('https://remote.example', [
      { id: 'remote-2', cwd: '/repo-2' },
    ]);
    expect(readWorkspaceHosts()).toEqual([
      {
        origin: 'http://localhost:5273',
        workspaces: [{ id: 'local', cwd: '/repo' }],
      },
      {
        origin: 'https://remote.example',
        workspaces: [{ id: 'remote-2', cwd: '/repo-2' }],
      },
    ]);
  });

  // 【補足】SSH 接続先（IP アドレス）や trusted/primary などの機能情報が永続化されると、
  // 共有端末で情報が残ったり古い権限情報を信用してしまう恐れがあるため、id/cwd/displayName だけを残す。
  it('persists identity fields only, dropping capability payloads and credentials', () => {
    rememberWorkspaceHost('https://remote.example', [
      {
        id: 'ws1',
        cwd: '/repo',
        displayName: 'Repo',
        // Extra capability fields must not reach localStorage.
        // 追加の機能（capability）フィールドを localStorage に書き込んではならない。
        trusted: true,
        primary: true,
        ssh: { host: '10.0.0.1', directory: '/repo' },
        // 【補足】`as never` は型検査を黙らせるためのキャスト。型に無いフィールドを意図的に渡している。
      } as never,
    ]);
    expect(readWorkspaceHosts()).toEqual([
      {
        origin: 'https://remote.example',
        workspaces: [{ id: 'ws1', cwd: '/repo', displayName: 'Repo' }],
      },
    ]);
    expect(localStorage.getItem('qwen-workspace-hosts')).not.toContain(
      '10.0.0.1',
    );
  });

  // 【補足】URL に user:password を含むオリジンや、型が不正な項目（id が数値）は読み込み時に捨てる。
  // localStorage は他コードや手動編集で壊れうる外部入力として扱う、という方針の確認。
  it('ignores malformed or credential-bearing saved targets', () => {
    localStorage.setItem(
      'qwen-workspace-hosts',
      JSON.stringify([
        { origin: 'https://user:password@remote.example', workspaces: [] },
        { origin: 'https://remote.example', workspaces: [{ id: 4 }] },
      ]),
    );
    expect(readWorkspaceHosts()).toEqual([]);
  });
});
