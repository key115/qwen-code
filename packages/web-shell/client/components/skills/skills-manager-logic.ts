import type { DaemonWorkspaceSkillStatus } from '@qwen-code/web-shell/daemon-react-sdk';

// 【補足】このファイルの役割: スキル管理画面（./SkillsManagerPage.tsx）の UI から切り離した
// 純粋なロジック（絞り込み・選択状態の維持・拡張機能ラベル）。React に依存しないため単体テストしやすい。
// 【補足】SkillLevelFilter は 'all' と、スキル状態型の level プロパティの型（'user' | 'project' |
// 'extension' | 'bundled' 等）のユニオン。`Type['prop']` はインデックスアクセス型で、既存の型から
// プロパティの型を取り出す（Java には無い型レベルの記法）。

export type SkillLevelFilter = 'all' | DaemonWorkspaceSkillStatus['level'];
export type SkillStatusFilter = 'all' | 'enabled' | 'disabled';

// 【補足】スキルを提供する拡張機能の表示名。表示名 → 内部名 → '-' の順にフォールバックする。
export function skillExtensionLabel(skill: DaemonWorkspaceSkillStatus): string {
  return skill.extensionDisplayName ?? skill.extensionName ?? '-';
}

// 【補足】レベル（提供元）・有効/無効・名前の部分一致（大文字小文字を無視）でスキル一覧を絞り込む。
// status は 'disabled' 以外（'ok' など）をすべて「有効」として扱う。
export function filterSkills(
  skills: readonly DaemonWorkspaceSkillStatus[],
  query: string,
  level: SkillLevelFilter = 'all',
  status: SkillStatusFilter = 'all',
): DaemonWorkspaceSkillStatus[] {
  const normalized = query.trim().toLowerCase();
  return skills.filter((skill) => {
    if (level !== 'all' && skill.level !== level) return false;
    if (status === 'disabled' && skill.status !== 'disabled') return false;
    if (status === 'enabled' && skill.status === 'disabled') return false;
    if (!normalized) return true;
    return skill.name.toLowerCase().includes(normalized);
  });
}

// 【補足】一覧の再読み込み後も、選択中のスキルがまだ存在すれば選択を維持し、消えていれば null に戻す。
// SkillsManagerPage.tsx の useEffect（スキル一覧の更新時）から呼ばれる。
export function preserveSkillSelection(
  name: string | null,
  skills: readonly DaemonWorkspaceSkillStatus[],
): string | null {
  return name && skills.some((skill) => skill.name === name) ? name : null;
}
