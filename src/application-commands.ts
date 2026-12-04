import type { PluginCommand } from '@work-studio/sdk';
import type { makeApplications } from './application.js';

const json = (input: unknown): unknown => JSON.parse(String(input ?? '{}'));

export function applicationCommands(active: () => ReturnType<typeof makeApplications>): Record<string, PluginCommand> {
  return {
    'dingtalk-oa.listApplicationForms': {
      summary: '搜索当前钉钉账号可见的审批模板，返回模板名称和流程编码',
      args: { query: { type: 'string' } }, expose: { agent: true },
      async run({ query }) { return active().list(String(query ?? '')); },
    },
    'dingtalk-oa.applicationForm': {
      summary: '读取指定流程的实时字段、必填项、合法选项和发起人部门',
      args: { processCode: { type: 'string', required: true } }, expose: { agent: true },
      async run({ processCode }) { return active().form(String(processCode)); },
    },
    'dingtalk-oa.prepareApplication': {
      summary: '按真实字段预填临时申请；department 传用户指定的部门，people 传按节点名称或审批人、抄送人分组的姓名数组 JSON，如 {"审批人":["本人"]}。用 open 打开返回的 ref。',
      args: { processCode: { type: 'string', required: true }, values: { type: 'string', required: true },
        department: { type: 'string' }, people: { type: 'string' } }, expose: { agent: true },
      async run({ processCode, values, department, people }) {
        return active().prepare(String(processCode), json(values), String(department ?? ''),
          people === undefined ? undefined : json(people));
      },
    },
    'dingtalk-oa.applicationDraft': {
      summary: '读取要显示的临时申请', args: {},
      async run({ ref }) { return active().view(ref); },
    },
    'dingtalk-oa.previewApplication': {
      summary: '校验用户填写的字段并预测审批路径',
      args: { values: { type: 'string', required: true }, department: { type: 'string', required: true },
        revision: { type: 'number', required: true }, people: { type: 'string' } },
      async run({ ref, revision, values, department, people }) {
        return active().preview(ref, revision, json(values), String(department), json(people));
      },
    },
    'dingtalk-oa.cancelApplication': {
      summary: '丢弃临时申请', args: { revision: { type: 'number', required: true } },
      async run({ ref, revision }) { return active().cancel(ref, revision); },
    },
    'dingtalk-oa.confirmApplication': {
      summary: '提交用户在中间表单确认的申请', args: { revision: { type: 'number', required: true } },
      expose: { agent: false },
      async run({ ref, revision }) { return active().confirm(ref, revision); },
    },
  };
}
