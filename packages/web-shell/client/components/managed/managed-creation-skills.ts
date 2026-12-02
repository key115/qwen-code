import type {
  ManagedSessionSkill,
  ManagedSessionSkills,
} from './managed-agent-provider';

// 【補足】このファイルの役割: 新規セッション作成時に添付する「スキル」（再利用可能な指示セット）の
// 取得元インターフェースと、外部から来た値がスキル配列として妥当かを検証する型ガードを提供する。
// 利用箇所: WorkspaceBindingCreator.tsx（保存済み作成設定の検証）、use-managed-skills.ts、
// ManagedSessionsPage.tsx（ホストから creationSkills として注入される）。

// 【補足】workspaceCwd はスキル探索の基準ディレクトリ。list は選択肢一覧、load は本文込みの
// スキル定義を取得する。どちらも AbortSignal で中断可能。
export interface ManagedCreationSkillsSource {
  workspaceCwd: string;
  list(signal: AbortSignal): Promise<ManagedSessionSkills['skills']>;
  load(signal: AbortSignal): Promise<ManagedSessionSkill[]>;
}

// 【補足】型ガード。条件: 配列で 256 件以下、各要素が既知のキーのみを持つオブジェクトで、
// name/description/body が文字列、任意項目（base_directory, model_invocable, user_invocable）は
// 型が合っていること。未知のキーがあれば拒否する（localStorage 等の改ざん・旧形式データ対策）。
export function isManagedSessionSkills(
  value: unknown,
): value is ManagedSessionSkill[] {
  return (
    Array.isArray(value) &&
    value.length <= 256 &&
    value.every((skill: unknown) => {
      if (!skill || typeof skill !== 'object' || Array.isArray(skill))
        return false;
      const item = skill as Record<string, unknown>;
      return (
        Object.keys(item).every((key) =>
          [
            'name',
            'description',
            'body',
            'base_directory',
            'model_invocable',
            'user_invocable',
          ].includes(key),
        ) &&
        typeof item['name'] === 'string' &&
        typeof item['description'] === 'string' &&
        typeof item['body'] === 'string' &&
        (item['base_directory'] === undefined ||
          typeof item['base_directory'] === 'string') &&
        (item['model_invocable'] === undefined ||
          typeof item['model_invocable'] === 'boolean') &&
        (item['user_invocable'] === undefined ||
          typeof item['user_invocable'] === 'boolean')
      );
    })
  );
}
