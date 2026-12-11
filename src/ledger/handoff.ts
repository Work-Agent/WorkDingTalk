/**
 * 交接：把一条台账任务翻成可以直接粘给助手的指令。
 *
 * 指令同时出现在工作台页（复制）和助手命令 ledger.tasks.instruction 里，
 * 两侧共用这一份模板，避免口径漂移。
 */
import type { TaskRow } from './types.ts';

const GUIDANCE =
  '执行前先用 read 工具读取原文（如果任务带 email:// 引用），不要凭摘要猜测；' +
  '涉及发送邮件、付款、删除等不可逆动作时，先把拟稿或步骤给我确认，不要直接执行。';

function stepsOf(task: TaskRow): string[] {
  switch (task.taskType) {
    case 'MEETING':
      return [
        '读原文，确认会议主题、时间、地点/线上链接、参会人与需要我准备的材料。',
        '列出需要我提前准备的事项与可能冲突的日程。',
        '起草一段参会确认或需要对方补充信息的回复。',
      ];
    case 'RESPOND':
      return [
        '读原文，提炼对方的问题与需要我确认的点。',
        '起草回复正文（称呼、结论先行、待确认项、落款），中文商务口吻。',
        '若涉及时间/金额/承诺，标注需要我拍板的地方。',
      ];
    case 'SCHEDULE':
      return [
        '读原文，列出对方期望的时间、地点/会议方式与参与人。',
        '给出 2~3 个可选时间段（考虑我这边的工作时间），并起草邀请正文。',
        '需要查日历或发邀请时，先说明你要调用哪个工具。',
      ];
    case 'REQUEST':
      return [
        '读原文，列出对方要的材料/信息清单。',
        '逐个标注：已有（给出文件位置）、需要我补、需要对方先提供。',
        '起草一封带清单的跟进邮件。',
      ];
    case 'PAY':
      return [
        '读原文，核对金额、币种、收款方、截止日期与发票要求。',
        '列出需要我确认的字段，起草付款/审批说明。',
      ];
    case 'REPORT':
      return [
        '读原文，明确汇报对象、范围与截止时间。',
        '给出汇报提纲与需要我补充的数据清单。',
      ];
    default:
      return [
        '读原文，说明这条任务具体要做什么。',
        '给出 2~4 步可执行的做法，并标出需要我决策的点。',
      ];
  }
}

export function instructionFor(task: TaskRow): string {
  const source =
    task.sourceType === 'email'
      ? `邮件 · ${task.fromName || task.fromAddr} ${task.fromAddr ? `<${task.fromAddr}>` : ''}${
          task.receivedAt
            ? ` · ${task.receivedAt.slice(0, 16).replace('T', ' ')}`
            : ''
        }`
      : '手动添加';
  const lines = [
    `我在待办工作台里有一条${task.kind === 'meeting' ? '会议' : '待办'}，请帮我处理。`,
    '',
    `任务：${task.title}`,
    `类型：${task.typeLabel}（${task.taskType}）`,
    `来源：${source}`,
    task.dueAt
      ? `${task.kind === 'meeting' ? '会议时间' : '截止'}：${task.dueAt.slice(0, 16).replace('T', ' ')}`
      : '',
    task.summary ? `摘要：${task.summary}` : '',
    task.externalRef ? `原文：${task.externalRef}` : '',
    '',
    '步骤：',
    ...stepsOf(task).map((step, index) => `${index + 1}. ${step}`),
    '',
    GUIDANCE,
  ];
  return lines.filter((line, index) => line !== '' || index === 0).join('\n');
}
