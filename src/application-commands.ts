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
      summary: '按真实字段预填临时申请；department 传用户指定的部门，people 传按节点名称或审批人、抄送人分组的姓名数组 JSON，如 {"审批人":["本人"]}。attachments 只传用户明确指定随单提交的对话原文件。保留原引用，传 JSON 数组，如 [{"ref":"材料.pdf","field":"附件"}]，field 可省略。用 open 打开返回的 ref。',
      args: { processCode: { type: 'string', required: true }, values: { type: 'string', required: true },
        department: { type: 'string' }, people: { type: 'string' }, attachments: { type: 'string' } }, expose: { agent: true },
      async run({ processCode, values, department, people, attachments }, ctx) {
        return active().prepare(String(processCode), json(values), String(department ?? ''),
          people === undefined ? undefined : json(people),
          attachments === undefined ? undefined : { refs: json(attachments), read: (ref) => ctx.fs.read(ref) });
      },
    },
    'dingtalk-oa.lookupApplication': {
      expose: { agent: false },
      summary: '在当前员工可见范围内查找人员或关联审批',
      args: { type: { type: 'string', required: true }, query: { type: 'string', required: true } },
      async run({ ref, type, query }) { return active().lookup(ref, String(type), String(query ?? '').trim()); },
    },
    'dingtalk-oa.resumeApplication': {
      expose: { agent: false },
      summary: '用户确认未在钉钉提交后恢复编辑', args: { revision: { type: 'number', required: true } },
      async run({ ref, revision }) { return active().resume(ref, revision); },
    },
    'dingtalk-oa.checkNativeApplication': {
      expose: { agent: false },
      summary: '查询本人在钉钉原表单发起的申请，按用户选择核验并关联原单',
      args: { revision: { type: 'number', required: true }, selected: { type: 'string' } },
      async run({ ref, revision, selected }) {
        return active().checkNative(ref, revision, selected === undefined ? undefined : String(selected));
      },
    },
    'dingtalk-oa.nativeApplicationForm': {
      expose: { agent: false },
      summary: '核验当前员工的原生钉钉表单入口',
      args: { revision: { type: 'number', required: true }, values: { type: 'string' }, department: { type: 'string' } },
      async run({ ref, revision, values, department }) {
        return active().nativeForm(ref, revision, values === undefined ? undefined : json(values),
          department === undefined ? undefined : String(department));
      },
    },
    'dingtalk-oa.applicationDraft': {
      expose: { agent: false },
      summary: '读取要显示的临时申请', args: {},
      async run({ ref }) { return active().view(ref); },
    },
    'dingtalk-oa.addApplicationFile': {
      expose: { agent: false },
      summary: '添加用户在当前草稿选择的图片或文件',
      args: { revision: { type: 'number', required: true }, field: { type: 'string', required: true },
        inputToken: { type: 'string', required: true }, name: { type: 'string', required: true } },
      async run({ ref, revision, field, inputToken, name }) {
        return active().addFile(ref, revision, String(field), String(inputToken), String(name));
      },
    },
    'dingtalk-oa.removeApplicationFile': {
      expose: { agent: false },
      summary: '从当前草稿移除文件',
      args: { revision: { type: 'number', required: true }, id: { type: 'string', required: true } },
      async run({ ref, revision, id }) { await active().removeFile(ref, revision, String(id)); },
    },
    'dingtalk-oa.moveApplicationFile': {
      expose: { agent: false },
      summary: '为暂存文件选择或更换当前草稿的附件栏',
      args: { revision: { type: 'number', required: true }, id: { type: 'string', required: true },
        field: { type: 'string', required: true } },
      async run({ ref, revision, id, field }) { await active().moveFile(ref, revision, String(id), String(field)); },
    },
    'dingtalk-oa.previewApplication': {
      summary: '校验用户填写的字段并预测审批路径',
      args: { values: { type: 'string', required: true }, department: { type: 'string', required: true },
        revision: { type: 'number', required: true }, people: { type: 'string' }, overtime: { type: 'string' } },
      expose: { agent: false },
      async run({ ref, revision, values, department, people, overtime }) {
        return active().preview(ref, revision, json(values), String(department), json(people), overtime === undefined ? undefined : json(overtime));
      },
    },
    'dingtalk-oa.cancelApplication': {
      expose: { agent: false },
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
