// 【補足】このファイルの役割: エージェントが `propose_goal` ツールで目標（goal）を提案したときの
// 承認ダイアログ本文を描画するコンポーネント。
// 呼び出し元: ./ToolApproval.tsx（request.toolName === 'propose_goal' のとき isGoal 分岐で使用。
// objective は request.rawInput.objective、content は承認リクエストの本文テキスト）。
// 「概要（overview）」タブでは `Outcome:` / `Done when:` 等の見出し付き下書き形式を節ごとに整形し、
// 「全文（full）」タブでは原文をそのまま表示する。スタイルは ToolApproval.module.css を共有。
import { useState } from 'react';
import { useI18n } from '../../i18n';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs';
import { sanitizeControlChars } from './toolFormatting';
import styles from './ToolApproval.module.css';

// 【補足】目標の下書き形式で使われる英語の節見出し → i18n（多言語化）キーの対応表。
// Record<string, string> は Java の Map<String, String> に相当する「キーも値も文字列のオブジェクト」の型。
const sectionLabels: Record<string, string> = {
  Outcome: 'approval.goal.outcome',
  'Done when': 'approval.goal.doneWhen',
  'Must not': 'approval.goal.mustNot',
  Budget: 'approval.goal.budget',
  'On block': 'approval.goal.onBlock',
  Context: 'approval.goal.context',
};

// 【補足】objective を節見出しで分割し、{ label: i18n キー, text: 本文 } の配列を返す。
// 例: "Outcome: X を作る Done when: テストが通る" →
//   [{ label: 'approval.goal.outcome', text: 'X を作る' }, { label: 'approval.goal.doneWhen', text: 'テストが通る' }]
// 下書き形式に当てはまらなければ空配列を返し、呼び出し側は原文表示にフォールバックする。
function splitSections(objective: string) {
  // 【補足】matchAll は g フラグ付き正規表現の全一致をイテレータで返す。スプレッド `[...]` で配列化。
  // 見出しは文頭または空白の直後にあるものだけを拾う（単語の途中の "Budget:" 等を誤検出しないため）。
  const matches = [
    ...objective.matchAll(
      /(?:^|\s)(Outcome|Done when|Must not|Budget|On block|Context):\s*/g,
    ),
  ];
  // Only format the draft convention; arbitrary objectives remain verbatim.
  // 下書きの規約形式だけを整形する。任意の目標文はそのまま（原文どおり）表示する。
  // 【補足】条件: 最初の見出しが `Outcome` であり、かつその前に空白以外の文字が無いこと。
  // `matches[0]?.[1]` はオプショナルチェーンで、一致が 0 件なら undefined になり例外にならない。
  if (
    matches[0]?.[1] !== 'Outcome' ||
    objective.slice(0, matches[0].index).trim()
  ) {
    return [];
  }
  // 【補足】各見出しの直後から「次の見出しの開始位置（最後なら文字列末尾）」までを本文として切り出す。
  return matches.map((match, index) => ({
    label: sectionLabels[match[1]],
    text: objective
      .slice(
        match.index + match[0].length,
        matches[index + 1]?.index ?? objective.length,
      )
      .trim(),
  }));
}

// 【補足】props: objective=提案された目標文、content=承認リクエストの全文（確認文言を含み得る）、
// id=本文コンテナの DOM id（ToolApproval.tsx が useId() で生成し、承認パネルの aria-describedby に
// 含めるので、スクリーンリーダーが承認前に目標本文を読み上げられる）。
export function GoalApprovalContent({
  objective,
  content,
  id,
}: {
  objective: string;
  content: string;
  id: string;
}) {
  const { t } = useI18n();
  const [view, setView] = useState('overview');
  // 【補足】表示する文字列はすべて sanitizeControlChars で制御文字・双方向制御文字を可視化/除去する
  // （./toolFormatting.ts。ターミナル制御や "trojan source" 風の表示偽装を防ぐセキュリティ対策）。
  const sections = splitSections(objective);
  const fullText = content || objective;
  const objectiveDisplay = sanitizeControlChars(objective);
  const fullTextDisplay = sanitizeControlChars(fullText);
  const sectionDisplays = sections.map((section) => ({
    ...section,
    text: sanitizeControlChars(section.text),
  }));
  // Confirmation text can warn that an existing goal will be replaced. Keep
  // that notice in the overview too, rather than hiding it behind a tab.
  // 確認文には「既存の目標が置き換えられる」旨の警告が含まれることがある。
  // その注意書きをタブの裏に隠さず、概要タブにも表示する。
  // 【補足】手順: 全文が objective で終わっていれば、その手前の部分を注意書きとみなす。
  // そうでなく全文と objective が異なれば全文を注意書きにし、同一なら注意書きなし（空文字）。
  const trimmedObjective = objective.trim();
  const prompt = fullText.trimEnd();
  const noticeText =
    trimmedObjective && prompt.endsWith(trimmedObjective)
      ? prompt.slice(0, -trimmedObjective.length).trim()
      : fullText !== objective
        ? fullText
        : '';
  const notice = sanitizeControlChars(noticeText);

  // 【補足】data-approval-shortcuts-ignore は ToolApproval 側のキーボードショートカット処理に
  // 「このタブ内のキー操作は無視せよ」と伝えるマーカー属性（ToolApproval の handleKeyDown が closest() で判定。
  // 矢印キーや数字キーの承認ショートカットが、タブ切り替え操作と衝突しないようにする）。
  // 概要タブ: 注意書き → 節ごとの見出し＋本文（節が無ければ objective か全文）。全文タブ: 全文のみ。
  return (
    <Tabs
      value={view}
      onValueChange={setView}
      className={styles.goalTabs}
      data-approval-shortcuts-ignore
    >
      <TabsList variant="line" aria-label={t('approval.goal.title')}>
        <TabsTrigger value="overview">
          {t('approval.goal.overview')}
        </TabsTrigger>
        <TabsTrigger value="full">{t('approval.goal.full')}</TabsTrigger>
      </TabsList>
      <div className={styles.goalBody} id={id}>
        <TabsContent value="overview" className={styles.goalPanel}>
          {objective && notice && <p className={styles.goalNotice}>{notice}</p>}
          {sectionDisplays.length ? (
            sectionDisplays.map((section, index) => (
              <section key={index} className={styles.goalSection}>
                <h3>{t(section.label)}</h3>
                <p>{section.text}</p>
              </section>
            ))
          ) : (
            <p>{objective ? objectiveDisplay : fullTextDisplay}</p>
          )}
        </TabsContent>
        <TabsContent value="full" className={styles.goalPanel}>
          <p>{fullTextDisplay}</p>
        </TabsContent>
      </div>
    </Tabs>
  );
}
