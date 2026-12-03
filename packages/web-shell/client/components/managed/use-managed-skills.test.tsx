// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type {
  ManagedAgentProvider,
  ManagedSessionSkills,
} from './managed-agent-provider';
import { useManagedSkills } from './use-managed-skills';
import type { ManagedCreationSkillsSource } from './managed-creation-skills';

// 【補足】このファイルの役割: ./use-managed-skills.ts の useManagedSkills フック（スキル一覧の遅延読み込み）を
// jsdom 上で検証する。フックには 2 つの取得経路があり、両方をテストする:
// - セッションあり: provider.skills.list(sessionId, ...) から取得し、一度読めばキャッシュする。
// - セッションなし（新規作成画面）: creationSkills（ManagedCreationSkillsSource）の list から取得し、
//   開くたびに読み直す。本文を読む load は一覧表示では呼ばれない。
// 共通の観点は「メニューを開くまで読まない」「失敗したら再オープンで再試行」「条件が変わったら
// 古い要求を中断（AbortSignal）し、遅れて届いた古い結果を表示しない」の 3 点。
// 実際の呼び出し元は ManagedSessionsPage.tsx と WorkspaceBindingCreator.tsx。
// 【補足】テスト間で共有する可変状態。Probe が描画のたびにこれらを読んでフックに渡すので、
// 値を書き換えて render() し直すと「props が変わった」状況を再現できる。
let root: Root;
let provider: ManagedAgentProvider;
let sessionId: string | undefined;
let creationSkills: ManagedCreationSkillsSource | undefined;
let current: ReturnType<typeof useManagedSkills>;
const catalog = {
  skills: [{ name: 'review', description: 'Published review.' }],
};

// 【補足】フックの戻り値を current に退避するだけの検証用コンポーネント（clientId は 'client' 固定）。
function Probe() {
  current = useManagedSkills(provider, 'client', sessionId, creationSkills);
  return null;
}
const render = () => act(async () => root.render(<Probe />));

// 【補足】毎回、セッション 'session-a' があり、provider.skills.list が catalog を返す状態から始める。
beforeEach(() => {
  root = createRoot(document.createElement('div'));
  sessionId = 'session-a';
  creationSkills = undefined;
  provider = {
    storageKey: 'tenant:actor',
    skills: { list: vi.fn().mockResolvedValue(catalog) },
  } as unknown as ManagedAgentProvider;
});
afterEach(async () => {
  await act(async () => root.unmount());
});

// 【補足】セッションありの遅延読み込みとキャッシュ:
// 1. 描画しただけでは list を呼ばず、メニューを開いた（onOpenChange(true)）ときに初めて取得する。
// 2. 閉じて再度開いても list は 1 回きり（キャッシュ）。
// 3. セッションを session-b に変えると取り直し、空の一覧（skills: []）でも loaded=true になる
//    （「空」と「未取得」を区別できること）。
it('lazily loads and caches a Session catalog including an empty catalog', async () => {
  await render();
  expect(provider.skills!.list).not.toHaveBeenCalled();
  await act(async () => current.onOpenChange(true));
  expect(current.skills).toEqual(catalog.skills);
  expect(current.loaded).toBe(true);
  await act(async () => current.onOpenChange(false));
  await act(async () => current.onOpenChange(true));
  expect(provider.skills!.list).toHaveBeenCalledOnce();
  vi.mocked(provider.skills!.list).mockResolvedValue({ skills: [] });
  sessionId = 'session-b';
  await render();
  expect(current.skills).toEqual([]);
  expect(current.loaded).toBe(true);
});

// 【補足】取得失敗時は error=true・loading=false になり、閉じて開き直すと再試行して成功表示に戻ることを確認する。
it('shows failure and retries when reopened', async () => {
  vi.mocked(provider.skills!.list).mockRejectedValueOnce(new Error('offline'));
  await render();
  await act(async () => current.onOpenChange(true));
  expect(current.error).toBe(true);
  expect(current.loading).toBe(false);
  await act(async () => current.onOpenChange(false));
  await act(async () => current.onOpenChange(true));
  expect(current.error).toBe(false);
  expect(current.skills).toEqual(catalog.skills);
});

// 【補足】取得途中でセッションが変わると、古い要求の AbortSignal が中断され、後から解決した
// 古い結果（'old'）は表示されないことを確認する。release は外から Promise を解決するための関数で、
// `let release!:` の `!` は「使う前に必ず代入される」と TypeScript に伝える確定代入アサーション。
// さらに provider.skills が無い（未対応）場合や sessionId も無い場合は supported=false・空一覧になる。
it('aborts old requests and hides late results across Session and provider changes', async () => {
  let release!: (value: ManagedSessionSkills) => void;
  vi.mocked(provider.skills!.list).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  await render();
  await act(async () => current.onOpenChange(true));
  expect(current.loading).toBe(true);
  const signal = vi.mocked(provider.skills!.list).mock.calls[0][1].signal!;
  sessionId = 'session-b';
  await render();
  expect(signal.aborted).toBe(true);
  await act(async () =>
    release({ skills: [{ name: 'old', description: 'Old.' }] }),
  );
  expect(current.skills).toEqual(catalog.skills);
  provider = { ...provider, skills: undefined };
  await render();
  expect(current.supported).toBe(false);
  expect(current.skills).toEqual([]);
  sessionId = undefined;
  await render();
  expect(current.supported).toBe(false);
});

// 【補足】新規作成用スキル取得元のモックを作るヘルパー。list は catalog を返し、load は呼ばれないことの検証用。
function creationSource(): ManagedCreationSkillsSource {
  return {
    workspaceCwd: '/selected-source',
    list: vi.fn().mockResolvedValue(catalog.skills),
    load: vi.fn(),
  };
}

// 【補足】セッションなし（作成画面）の経路: 開くまで読まず、開くたびに list を呼び直して最新の有効スキルを反映する
// （2 回目は空配列）。onOpenChange の関数参照は再描画しても同一（useCallback で安定化）であること、
// 本文を読む load やセッション用 provider.skills.list は呼ばれないことも確認する。
it('lazily lists creation Skills and refreshes enabled entries on reopening', async () => {
  sessionId = undefined;
  creationSkills = creationSource();
  await render();
  const onOpenChange = current.onOpenChange;
  expect(current.supported).toBe(true);
  expect(creationSkills.list).not.toHaveBeenCalled();
  await act(async () => current.onOpenChange(true));
  expect(current.skills).toEqual(catalog.skills);
  expect(current.loaded).toBe(true);
  expect(current.onOpenChange).toBe(onOpenChange);
  await act(async () => current.onOpenChange(false));
  vi.mocked(creationSkills.list).mockResolvedValue([]);
  await act(async () => current.onOpenChange(true));
  expect(current.skills).toEqual([]);
  expect(current.loaded).toBe(true);
  expect(creationSkills.list).toHaveBeenCalledTimes(2);
  expect(creationSkills.load).not.toHaveBeenCalled();
  expect(provider.skills!.list).not.toHaveBeenCalled();
});

// 【補足】作成画面での一覧取得失敗 → 再オープンで再試行して成功。その間もスキル本文（load）は読まない。
it('retries failed creation metadata on reopening without loading bodies', async () => {
  sessionId = undefined;
  creationSkills = creationSource();
  vi.mocked(creationSkills.list).mockRejectedValueOnce(new Error('offline'));
  await render();
  await act(async () => current.onOpenChange(true));
  expect(current.error).toBe(true);
  expect(current.loading).toBe(false);
  await act(async () => current.onOpenChange(false));
  await act(async () => current.onOpenChange(true));
  expect(current.error).toBe(false);
  expect(current.skills).toEqual(catalog.skills);
  expect(creationSkills.load).not.toHaveBeenCalled();
});

// 【補足】作成画面で取得途中に取得元（workspaceCwd）が変わると古い要求を中断し、遅れて届いた結果を捨てる。
// list の第 1 引数が AbortSignal なので mock.calls[0][0] で取り出している。取得元が消えたら supported=false。
it('aborts and hides creation results when the selected source changes or disappears', async () => {
  sessionId = undefined;
  creationSkills = creationSource();
  let release!: (value: ManagedSessionSkills['skills']) => void;
  vi.mocked(creationSkills.list).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  await render();
  await act(async () => current.onOpenChange(true));
  expect(current.loading).toBe(true);
  const signal = vi.mocked(creationSkills.list).mock.calls[0][0];
  creationSkills = { ...creationSource(), workspaceCwd: '/another-source' };
  await render();
  expect(signal.aborted).toBe(true);
  await act(async () => release([{ name: 'old', description: 'Old.' }]));
  expect(current.skills).toEqual(catalog.skills);
  creationSkills = undefined;
  await render();
  expect(current.supported).toBe(false);
  expect(current.skills).toEqual([]);
});

// 【補足】セッションが存在するなら creationSkills が渡されていても無視し、セッションに固定された
// カタログ（provider.skills.list）だけを使う。provider が未対応になっても creationSkills へはフォールバックしない。
it('uses only the pinned Session catalog once a Session exists', async () => {
  creationSkills = creationSource();
  await render();
  await act(async () => current.onOpenChange(true));
  expect(provider.skills!.list).toHaveBeenCalledWith(
    'session-a',
    expect.objectContaining({ clientId: 'client' }),
  );
  expect(creationSkills.list).not.toHaveBeenCalled();
  provider = { ...provider, skills: undefined };
  await render();
  expect(current.supported).toBe(false);
  expect(current.skills).toEqual([]);
  expect(creationSkills.list).not.toHaveBeenCalled();
});
