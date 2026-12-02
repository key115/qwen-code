import { useCallback, useEffect, useState } from 'react';
import type { ManagedCreationSkillsSource } from './managed-creation-skills';
import type {
  ManagedAgentProvider,
  ManagedSessionSkills,
} from './managed-agent-provider';

// 【補足】このファイルの役割: スキル（再利用可能な指示セット。スラッシュコマンドとして呼べる）の
// 一覧を取得する React フック useManagedSkills を提供する。2 つのモードがある:
// - セッションあり: provider.skills.list() でそのセッションで使えるスキルを取得（1 回読めばキャッシュ）。
// - セッションなし（新規作成画面）: 呼び出し元から渡された creationSkills（ManagedCreationSkillsSource）
//   から取得し、閉じるたびに破棄して開くたびに読み直す。
// 主な呼び出し元: ManagedSessionsPage.tsx（入力欄のコマンド補完）、WorkspaceBindingCreator.tsx（作成時）。
// 読み込みはメニュー等が開いたとき（onOpenChange(true)）にだけ行う遅延読み込み。

// 【補足】戻り値: supported（取得手段があるか）、skills、commands（スラッシュコマンド補完用に
// 変換したもの）、loading / loaded / error、onOpenChange（UI の開閉通知を受けるコールバック）。
export function useManagedSkills(
  provider: ManagedAgentProvider,
  clientId: string,
  sessionId: string | undefined,
  creationSkills?: ManagedCreationSkillsSource,
) {
  const source = sessionId ? undefined : creationSkills;
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<{
    provider: ManagedAgentProvider;
    clientId: string;
    sessionId?: string;
    source?: ManagedCreationSkillsSource;
    skills?: ManagedSessionSkills['skills'];
    error: boolean;
  }>();
  // 【補足】state が現在の取得条件（provider / clientId / sessionId / source）のものなら採用する。
  // 条件が変わった直後の古いスキル一覧を表示しないための照合。
  const current =
    state?.provider === provider &&
    state.clientId === clientId &&
    state.sessionId === sessionId &&
    state.source === source
      ? state
      : undefined;
  const loaded = current?.skills !== undefined;
  const supported = sessionId ? Boolean(provider.skills) : Boolean(source);
  const needsLoad = !sessionId || !loaded;
  const onOpenChange = useCallback(
    (next: boolean) => {
      if (!next && !sessionId) setState(undefined);
      setOpen(next);
    },
    [sessionId],
  );

  // 【補足】開いていて、取得手段があり、読み込みが必要なときだけ取得する。
  // `provider.skills!` の `!` は非 null アサーション（supported の判定で存在が保証済みと
  // コンパイラに伝える）。中断後に届いた結果は捨てる。
  useEffect(() => {
    if (!open || !supported || !needsLoad) return;
    const abort = new AbortController();
    const owner = { provider, clientId, sessionId, source };
    setState({ ...owner, error: false });
    const request = sessionId
      ? provider
          .skills!.list(sessionId, { clientId, signal: abort.signal })
          .then(({ skills }) => skills)
      : source!.list(abort.signal);
    void request
      .then((skills) => {
        if (!abort.signal.aborted) setState({ ...owner, skills, error: false });
      })
      .catch(() => {
        if (!abort.signal.aborted) setState({ ...owner, error: true });
      });
    return () => abort.abort();
  }, [provider, clientId, sessionId, source, open, supported, needsLoad]);

  const skills = current?.skills ?? [];
  return {
    supported,
    skills,
    commands: skills.map(({ name, description }) => ({
      name,
      description,
      source: 'skill',
      displayCategory: 'skill' as const,
    })),
    loading: supported && open && !loaded && !current?.error,
    loaded,
    error: current?.error === true,
    onOpenChange,
  };
}
