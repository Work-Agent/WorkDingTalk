---
name: ledger-today
description: 汇总今天的日程、钉钉@我消息、邮件待办，生成日清清单并跟进任务状态。
---

# 日清工作台

用 `ledger.*` 命令读取本机日清工作台的数据：邮件待办、钉钉「@我」消息、钉钉日程都在同一张任务表里。插件只做只读聚合与本地整理，发消息、回邮件等写操作仍走对应产品的能力。

## 生成今天的日清

1. 运行 `ledger.today`：返回 `brief`（meetings/mentions/tasks/overdue/done）和可直接粘贴的 `text`。
2. 用户没有额外要求时，按 `text` 的结构回答：先今日日程，再逾期待办、@我、待办，最后今天已完成。
3. 需要重新拉取时：`ledger.sync`（邮件）与 `ledger.dws.sync`（钉钉日程）。`ledger.dws.status` 可看授权、监听与最近同步状态。

## 跟进任务

- 列表：`ledger.tasks.list`，参数 `status`（open/doing/done/ignored/all）、`source`（email/dingtalk/manual）、`kind`（meeting/todo）、`q`、`limit`。
- 新增：`ledger.tasks.add`，至少给 `title`；可给 `dueAt`（ISO 时间）、`taskType`、`priority`、`kind`。
- 状态：`ledger.tasks.setStatus`（`id` + `status`）；类型修正：`ledger.tasks.setType`。
- 准备执行：`ledger.tasks.instruction` 返回交回给当前助手的执行指令文本；把它作为下一步任务的上下文。


## 每日便签

- 插件把 db 里的任务投影成 markdown：`<dataDir>/notes/YYYY-MM-DD.md`；db 是真相源，便签只是投影，页面上的「便签」页签读的就是它。
- `ledger.note.today`：读取今天的便签（会自动按最新任务重生成）；`ledger.note.write`：强制重写今天的文件。
- 手动便签：`ledger.note.add`（`text`）往「便签」区加一行；`ledger.note.toggleManual`（`text` + `done`）勾选/取消。手动行只写在 markdown 里，不进任务库，重生成会原样保留。
- 每行任务带 `^t-<id>` 锚点，页面上勾选复选框会回写任务状态；你写回答或做整理时不要删锚点。
- 用户在「手记」区手写、不带锚点的行会被原样保留，重写不会丢；不要把手写内容改写成任务行。
- 跨天不搬运任务：新一天只把昨天未完成且有截止时间的标成「逾期」，任务归属仍以 db 为准。
- 需要发日报、贴文档时，直接引用 `ledger.note.today` 返回的 markdown。

## 口径

- 会议按 `dueAt` 排序，会前提醒由插件按设置自动发，不需要在回答里重复提醒时间。
- `@我` 消息来自钉钉实时监听，只保存标题与摘要；回复前先读原文或询问用户原意，不要凭空回复。
- 来源用 `sourceType` 区分（email / dingtalk / manual），回答时说明来源，别把邮件内容说成钉钉消息。
