import { quoteRef, type Approval, type ApprovalDetails, type Attachment, type Quote } from './approval.js';

type DemoApproval = { approval: Approval; attachments: Attachment[] };

export const quote: Quote = {
  type: 'quote',
  ref: quoteRef,
  locator: 'dingtalk-oa:quote:DEMO-QUOTE-1',
  title: '配件报价单（演示）',
  item: '两套调试线和转接模块',
  amount: 860,
};

export function makeApproval(
  id: string,
  fields: ApprovalDetails,
): Approval {
  return {
    ...fields,
    id,
    type: 'approval',
    ref: 'dingtalk-oa://instances/' + id,
    locator: 'dingtalk-oa:approval:' + id,
  };
}

export function quoteAttachment(): Attachment {
  return {
    type: 'attachment',
    locator: 'dingtalk-oa:attachment:quote',
    name: '配件报价单',
    amount: quote.amount,
    fields: [
      { label: '票据编号', value: 'DEMO-QUOTE-1' },
      { label: '采购内容', value: quote.item },
    ],
  };
}

export function initialApprovals(): DemoApproval[] {
  return [
    ...['陈晨', '李然'].map((name, index) => ({
      approval: makeApproval('OA-LEAVE-' + (index + 1), {
        title: '请假申请', applicant: name, department: '研发部', status: '待我审批', amount: 0,
        fields: [{ label: '类型', value: '年假' }, { label: '天数', value: String(index + 1) }],
      }),
      attachments: [],
    })),
    {
      approval: makeApproval('OA-1024', {
        title: '上海差旅报销',
        applicant: '王敏',
        department: '客户交付部',
        status: '待我审批',
        amount: 2460,
        fields: [
          { label: '出差事由', value: '赴上海支持客户联调' },
          { label: '交通申报', value: '¥1,260' },
          { label: '住宿申报', value: '¥1,200' },
        ],
      }),
      attachments: [
        {
          type: 'attachment',
          locator: 'dingtalk-oa:attachment:transport',
          name: '交通票据',
          amount: 1260,
          fields: [
            { label: '票据编号', value: 'DEMO-TRANS-01' },
            { label: '内容', value: '上海差旅往返交通' },
          ],
        },
        {
          type: 'attachment',
          locator: 'dingtalk-oa:attachment:lodging',
          name: '住宿发票',
          amount: 800,
          fields: [
            { label: '票据编号', value: 'DEMO-LODGE-01' },
            { label: '内容', value: '上海差旅住宿' },
          ],
        },
      ],
    },
    {
      approval: makeApproval('OA-1025', {
        title: '测试设备配件采购',
        applicant: '刘洋',
        department: '研发部',
        status: '待我审批',
        amount: 860,
        fields: [{ label: '采购内容', value: quote.item }],
      }),
      attachments: [quoteAttachment()],
    },
    {
      approval: makeApproval('OA-1026', {
        title: '项目招待费报销',
        applicant: '赵倩',
        department: '项目管理部',
        status: '待我审批',
        amount: 420,
        fields: [{ label: '费用用途', value: '客户现场项目会议' }],
      }),
      attachments: [
        {
          type: 'attachment',
          locator: 'dingtalk-oa:attachment:meeting',
          name: '项目会议票据',
          amount: 420,
          fields: [{ label: '票据编号', value: 'DEMO-MEETING-01' }],
        },
      ],
    },
  ];
}
