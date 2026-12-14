import type { NativeMaterial } from './application-contract.js';
import { object } from './dws.js';

// 只展示实时模板允许的业务字段。隐藏、系统维护和后台关联字段不能变成可填写的普通控件。
const editable = new Set([
  'contract_name', 'contract_number', 'contract_amount_type', 'contract_amount', 'contract_term_type',
  'contract_period_start_date', 'contract_period_end_date', 'contract_description', 'contract_sign_mode',
  'contract_sign_date', 'contract_seal_type', 'contract_sign_note', 'seal_sign_remark', 'paymentMoney',
  'employee', 'position', 'entryDate', 'lastDay', 'reasonmemo', 'effectiveDay',
]);
const nativeOnly = new Set([
  'contract_files', 'contract_attachments', 'contract_mine_info', 'contract_opposite_info', 'seal_files',
  'electronicInvoice', 'paymentAttachement', 'supplier', 'paymentAccount', 'department', 'mobileNumber',
  'employeeType', 'actualApplicant', 'hrm_field_sys00-name', 'hrm_field_sys00-deptIds', 'reason',
  'hrm_field_sys00-email', 'hrm_field_sys06',
]);
const enabled = (v: unknown) => v === true || v === 'true' || v === 1 || v === '1';
const invisible = (v: unknown) => v === false || v === 'false' || v === 0 || v === '0';

export function nativeMaterials(row: Record<string, unknown>, type: string): NativeMaterial[] {
  const props = object(row.props);
  if (!props) return [];
  if (type === 'FormRelateField' || type === 'CRMCustomerField') {
    const names = Array.isArray(props.fields) ? props.fields.map((item) => object(object(item)?.props)?.label) : [];
    const name = names.find((label) => label === '客户名称' || label === '供应商名称' || label === '访客姓名');
    return [{ name: name ?? (type === 'CRMCustomerField' ? '客户名称' : typeof props.label === 'string' ? props.label : '档案名称'), input: 'lookup', required: enabled(props.required) }];
  }
  if (type !== 'DDBizSuite' || !['open.com.dd.suite.icontract', 'open.com.dd.suite.seal',
    'dingtalk.businessFinance.payment', 'hrm.hire', 'hrm.termination', 'dingtalk.hrm.integratedSuite'].includes(String(props.bizType))) return [];
  const children = row.children ?? props.children;
  if (!Array.isArray(children)) return [];
  const visible = object(props.childFieldVisible);
  return children.flatMap((raw): NativeMaterial[] => {
    const child = object(raw);
    const p = object(child?.props);
    const alias = p?.bizAlias;
    if (!p || typeof alias !== 'string' || typeof p.label !== 'string' || !p.label.trim() ||
      enabled(p.hidden) || enabled(p.readOnly) || enabled(p.readonly) || enabled(p.disabled) || invisible(visible?.[alias])) return [];
    const field = { name: p.label, required: enabled(p.required) || (Array.isArray(p.validate) &&
      p.validate.some((rule) => enabled(object(rule)?.required) || object(rule)?.type === 'required')) };
    if (nativeOnly.has(alias)) return [{ ...field, input: 'native' }];
    if (!editable.has(alias)) return [];
    switch (child?.componentName ?? child?.componentType) {
      case 'MoneyField': return [{ ...field, input: 'money' }];
      case 'DDDateField': return [{ ...field, input: 'date' }];
      case 'TextField': return [{ ...field, input: 'text' }];
      case 'TextareaField': return [{ ...field, input: 'textarea' }];
      case 'DDSelectField': {
        const options = Array.isArray(p.options) ? p.options.flatMap((option) => {
          const value = typeof option === 'string' ? option : object(option)?.value;
          return typeof value === 'string' && value ? [value] : [];
        }) : [];
        if (options.length) return [{ ...field, input: 'select', options }];
      }
    }
    return [{ ...field, input: 'native' }];
  });
}

// 仅核对钉钉返回的入口。宿主只接受 HTTPS，实际打开地址始终由已核实的组织和模板生成。
export function verifyTravelEntry(value: unknown, corp: string, code: string): boolean {
  if (typeof value !== 'string') return false;
  try {
    const link = new URL(value);
    const single = (args: URLSearchParams, key: string, expected: string) =>
      args.getAll(key).length === 1 && args.get(key) === expected;
    if (link.protocol !== 'dingtalk:' || link.host !== 'dingtalkclient' || link.pathname !== '/action/openapp' ||
      !single(link.searchParams, 'corpid', corp) || link.searchParams.getAll('redirect_url').length !== 1) return false;
    const target = new URL(link.searchParams.get('redirect_url')!);
    if (target.origin !== 'https://aflow.dingtalk.com' || target.username || target.password ||
      target.pathname !== '/dingtalk/mobile/homepage.htm' || !single(target.searchParams, 'corpid', corp) ||
      !single(target.searchParams, 'appUuid', corp) || !target.hash.startsWith('#/custom?')) return false;
    return single(new URLSearchParams(target.hash.slice(9)), 'processCode', code);
  } catch { return false; }
}
