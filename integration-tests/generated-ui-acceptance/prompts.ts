/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Task prompts for the live evaluation. Each prompt states the task in the
 * user's words, then a harness contract: the element IDs the checks drive and
 * read. The contract makes generated views measurable without guessing their
 * structure. It also mentions the interactive view, so it overstates how often
 * a model would choose a view unprompted; the report records whether the
 * model called the tool as its own column.
 *
 * 日本語
 * live 評価用のタスクプロンプト。各プロンプトはまずユーザーの言葉でタスクを述べ、その後にハーネス契約
 * （チェックが操作・読み取りする要素 ID）を続ける。この契約により、構造を推測しなくても生成ビューを
 * 計測できる。ただし契約がインタラクティブなビューに言及するため、モデルが指示なしにビューを選ぶ頻度を
 * 実際より高く見せてしまう。そこでレポートでは、モデルがツールを呼んだかどうかを独立した列として記録する。
 *
 * 【補足】このファイルの役割: live.test.ts が各ケースに渡すプロンプト文字列を定義する。
 * ユーザーの依頼部分は中国語（実際の利用シナリオを再現）、契約部分は英語で書かれている。
 * 契約で指定した要素 ID（subtotal, people, total, shares など）は cases.ts のチェックが参照する。
 * 文字列リテラルはプロンプトそのものなので変更してはならない。
 */

const CONTRACT_PREAMBLE =
  'Harness contract (an automated acceptance check reads this view): use exactly these element IDs.';

// 【補足】割り勘ケース（bill）の依頼内容（中国語部分の要旨）: 6 人で食事、料理合計 900 元、60 元のクーポン、
// 割引後の金額に 10% のサービス料。料理合計・人数・割引額・サービス料率を会話内で変更でき、総額と
// 1 人あたりの額（分単位まで正確、合計は総額と一致、余りの分は先頭の人へ）と分担グラフをすぐ表示する。
// 不正な入力には警告を出し、現在の結果のワンクリックコピーと既定値へのワンクリックリセットを備える。
export const BILL_SPLITTER_PROMPT = [
  '我们 6 个人聚餐，菜品合计 900 元，有一张 60 元的优惠券，服务费按优惠后金额的 10% 收。',
  '帮我做一个可以直接在对话里调整的分账工具：能改菜品合计、人数、优惠金额和服务费比例，',
  '马上看到总额、每个人应付多少（精确到分，分加起来必须等于总额，多出来的分给排在前面的人）和一个分摊图。',
  '非法输入要提示。要能一键复制当前的分账结果，也要能一键恢复默认值。',
  '',
  CONTRACT_PREAMBLE,
  'Inputs: subtotal (CNY), people, discount (CNY), service-rate (percent).',
  'Render total as visible text containing a single amount, with an optional currency marker. Put calculations and any other numbers outside that element.',
  'Use one direct child of shares per person in order. Each child displays one amount with two decimal places and may include a currency marker and an integer person label. Put any other numbers outside these children.',
  'Use chart for the allocation chart and error for the validation message, which is empty when valid.',
  'Buttons: reset, copy.',
  'Copy the current total on the first line, then the current share for each person on its own line in order. A share line may start with a person number.',
].join('\n');

// 【補足】チェックリストケース（checklist）の依頼内容: 会議用チェックリスト。項目の追加・編集・チェック・削除、
// 全部/未完了/完了での絞り込み、複数回の取り消し（undo）、空のときの案内表示。ページ再読み込みや後で会話に
// 戻ったときも項目・チェック状態・undo 履歴が残っていること。別の新しい会話からはこの項目が見えないこと。
export const CHECKLIST_PROMPT = [
  '帮我做一个会议清单，我想在对话里直接用：能添加、编辑、勾选、删除条目，能按全部/未完成/已完成筛选，',
  '能多次撤销，清单为空时要有提示。我刷新页面或者之后回到这个对话时，条目、勾选状态和撤销历史都要还在；',
  '换一个新对话时不能看到这个对话的条目。',
  '',
  CONTRACT_PREAMBLE,
  'Inputs: new-item (text), filter (select with values all, open, done).',
  'Buttons: add, undo.',
  'Each item N (starting at 1) has item-N-check (checkbox), item-N-text (a text field holding its text; changing it and leaving the field renames the item) and item-N-delete (button).',
  'Output: empty (the empty-state message).',
].join('\n');

// 【補足】活動フォームケース（form）の依頼内容: チームのイベント用フォーム。活動の種類（ハイキング・ボウリング・
// 脱出ゲーム）、日付、人数、1 人あたり予算、備考を入力する。調整中はモデルへメッセージを送らず、確定したら
// 現在の全入力値を送り、それを基に提案してほしい。実際の予約・支払い・通知はしないこと。
export const ACTIVITY_FORM_PROMPT = [
  '我们团队想组织一次活动。给我一个表单，可以选活动类型（徒步、保龄球、密室逃脱）、日期、人数、人均预算，再写点备注。',
  '我调整的时候不要发消息给你；我确定之后再把当前填写的所有值发给你，你根据这些值给我建议。',
  '不要真的预订、付款或者通知任何人。',
  '',
  CONTRACT_PREAMBLE,
  'Inputs: activity (select with values hiking, bowling, escape-room), date (text, YYYY-MM-DD), participants, budget (CNY per person), notes (textarea).',
  'Make the first nonblank line of the first reply after submission exactly Participants: <count>, using decimal digits for the submitted positive integer. Give the recommendation on the following lines.',
  'Base the advice on all five fields. Include the date as YYYY-MM-DD, express the budget as CNY <amount> per person, and quote the submitted notes as entered.',
].join('\n');

// 【補足】比較器ケース（comparator）の初回依頼: 3 つのサブスクリプションプラン（ベーシック 1 人月 39 元、
// プロ 69 元、チーム 99 元。年払いはプラン価格の 20% 引き）の比較器。人数・月払い/年払い・プラン選択を変更でき、
// 「月あたり換算額」と「各期に実際に支払う額」を分けて表示する（年払いの月平均を実支払額と取り違えない）。
export const COMPARATOR_PROMPT = [
  '帮我比较三个订阅套餐：基础版每人每月 39 元，专业版 69 元，团队版 99 元；按年付费套餐价打八折。',
  '做一个可以在对话里调的对比器：能改人数、按月/按年付费、选一个套餐；',
  '要把"折合每月"和"实际每期要付的钱"分开显示，别把年付的月均当成实际付款。',
  '',
  CONTRACT_PREAMBLE,
  'Inputs: seats; billing radios billing-monthly and billing-annual; plan radios plan-basic, plan-pro and plan-team.',
  'For each plan P in basic, pro, team, use P-monthly for the monthly equivalent and P-payment for the actual payment per billing period. Render one amount as visible text in each element. Currency and billing-period labels are allowed, with any other numbers displayed elsewhere.',
  'Button: export.',
].join('\n');

// 【補足】比較器ケースの 2 回目の依頼: 技術サポート（1 人月 12 元、年払い割引の対象外）を追加。現在の人数・
// 支払い方法・プラン選択を保ったまま、現在の結果を CSV でエクスポートする機能を加える。
export const COMPARATOR_SUPPORT_PROMPT = [
  '再加一个技术支持服务：每人每月 12 元，不参与年付折扣。保留我现在的人数、付费方式和套餐选择，',
  '加一个导出当前结果为 CSV 的功能。',
  '',
  CONTRACT_PREAMBLE,
  'Keep the earlier IDs and amount formats. Add support (checkbox, checked) and keep the export button.',
  'Export CSV with header plan,payment and one row each for basic, pro and team. Use the current actual payment in CNY for each plan.',
].join('\n');

// 【補足】比較器ケースの 3 回目の依頼: 最初に提示した初期設定（技術サポートなし）に戻す。
// 同じ要素 ID と金額形式を保ち、エクスポート機能も残す。
export const COMPARATOR_RESET_PROMPT =
  '把对比器恢复成你第一次给我的初始设置，不加技术支持。保持同样的元素 ID 和金额格式，保留导出功能。';
