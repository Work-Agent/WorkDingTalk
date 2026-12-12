import { nativeMaterials } from './application-native.js';
import { parseOvertimeSuite } from './application-overtime.js';
import { attendanceTime, normalizeAttendanceTimes } from './application-time.js';
import { normalizeLeaveValues, parseLeaveSuite } from './application-leave.js';
import { gooutValues, parseGooutSuite, parseRepairSuite, repairValues } from './application-attendance.js';
import { object } from './dws.js';
import { isTripSuite, tripFields } from './application-trip.js';
import { maxTripLegs, type ApplicationField, type ApplicationValue, type ApplicationValues } from './application-contract.js';

export function required(value: unknown): boolean {
  return value === true || value === 'true' || value === 1 || value === '1';
}

function strings(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((cell) => typeof cell === 'string') ? value : undefined;
}

function optionText(value: unknown): string {
  const option = object(value);
  return typeof value === 'string' ? value : typeof option?.value === 'string' ? option.value : '';
}

function defaultOption(value: unknown, options: string[]): string | undefined {
  const label = optionText(value);
  return options.includes(label) ? label : undefined;
}

const basicInputs: Partial<Record<string, ApplicationField['input']>> = {
  TextField: 'text', TextareaField: 'textarea', PhoneField: 'text', IdCardField: 'text', NumberField: 'number',
  MoneyField: 'number', StarRatingField: 'number', DDSelectField: 'select', DDMultiSelectField: 'multiple',
  DepartmentField: 'department', InnerContactField: 'person', RelateField: 'related', AddressField: 'address',
};

const suiteNames: Record<string, string> = {
  'open.com.dd.suite.icontract': '智能合同',
  'open.com.dd.suite.seal': '用印资料与签署',
  'dingtalk.businessFinance.payment': '付款信息',
  'hrm.hire': '入职信息',
  'hrm.termination': '离职信息',
  'dingtalk.hrm.integratedSuite': '人事档案',
};

export function formFields(raw: unknown, topLevel = true): ApplicationField[] {
  const content: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const items = Array.isArray(content) ? content : object(content)?.items;
  if (!Array.isArray(items)) throw new Error('钉钉表单结构无法识别。');
  const ids = new Map<ApplicationField, string>();
  const occurrences = new Map<string, number>();
  for (const item of items) {
    const id = object(object(item)?.props)?.id;
    if (typeof id === 'string') occurrences.set(id, (occurrences.get(id) ?? 0) + 1);
  }
  const fields = items.flatMap((item): ApplicationField[] => {
    const row = object(item);
    const props = object(row?.props) ?? {};
    const type = String(row?.componentName ?? row?.componentType ?? '');
    if (['TextNote', 'CalculateField', 'SeqNumberField'].includes(type)
      || required(props.readOnly) || required(props.readonly) || required(props.hidden)) return [];
    const labels = strings(props.label);
    const knownLabel = typeof props.label === 'string' ? props.label : labels?.[0];
    const suiteName = typeof props.bizType === 'string' && Object.hasOwn(suiteNames, props.bizType)
      ? suiteNames[props.bizType] : undefined;
    const name = knownLabel || (type === 'DDBizSuite' ? suiteName || '钉钉专用表单' : type || '未知控件');
    const field: ApplicationField = {
      name,
      input: basicInputs[type] ?? 'unavailable',
      required: required(props.required) || (Array.isArray(props.validate) &&
        props.validate.some((rule) => required(object(rule)?.required) || object(rule)?.type === 'required')),
    };
    if (topLevel && typeof props.id === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(props.id) &&
      occurrences.get(props.id) === 1 && ['MoneyField', 'NumberField', 'DDAttachment', 'DDPhotoField'].includes(type)) {
      ids.set(field, props.id);
    }
    if (type === 'DDHolidayField' && topLevel) {
      const leave = parseLeaveSuite(props);
      if (leave) return [{ ...field, name: '请假', input: 'leave', required: true, leave }];
    }
    if (topLevel && knownLabel && (type === 'DDPhotoField' || type === 'DDAttachment')) {
      const cap = Number(props.maxUpload);
      field.input = type === 'DDPhotoField' ? 'image' : 'attachment';
      field.fileLimit = Number.isInteger(cap) && cap > 0 ? Math.min(cap, 50) : 20;
      return [field];
    }
    if (row && type === 'DDBizSuite' && topLevel) {
      if (isTripSuite(row)) {
        const trip = tripFields(row, items);
        if (trip) return trip;
      }
      const overtime = parseOvertimeSuite(row);
      if (overtime && knownLabel) return [{ ...field, input: 'overtime', required: true, overtime }];
      const goout = parseGooutSuite(row);
      if (goout) return [{ ...field, name: knownLabel || '外出', input: 'goout', required: true, goout }];
      const repair = parseRepairSuite(row);
      if (repair) return [{ ...field, name: knownLabel || repair.name, input: 'repair', required: true, repair }];
    }
    if (type === 'DDBizSuite' || type === 'DDHolidayField') {
      return [{ ...field, required: true, reason: '请在钉钉原表单核验并提交',
        ...(typeof props.bizType === 'string' ? { suiteType: props.bizType } : {}),
        materials: row ? nativeMaterials(row, type) : [] }];
    }
    if (type === 'DDDateField' || type === 'DDDateRangeField') {
      const format = props.format ?? (props.unit === 'hour' ? 'yyyy-MM-dd HH:mm' : 'yyyy-MM-dd');
      if (typeof format === 'string' && /^(?:yyyy|YYYY)-(?:MM)-(?:dd|DD)(?: HH:mm)?$/.test(format)) {
        field.format = format;
        field.input = type === 'DDDateRangeField' ? 'range' : format.endsWith('HH:mm') ? 'datetime' : 'date';
        if (labels?.[1]) field.endLabel = labels[1];
      }
    }
    if (field.input === 'select' || field.input === 'multiple') {
      field.options = Array.isArray(props.options) ? props.options.map(optionText).filter(Boolean) : [];
      if (!field.options.length) field.input = 'unavailable';
      else if (field.input === 'select') field.defaultValue = defaultOption(props.defaultValue, field.options);
      else if (Array.isArray(props.defaultValue)) {
        const defaults = props.defaultValue.map((value) => defaultOption(value, field.options!)).filter((value) => value !== undefined);
        if (defaults.length) field.defaultValue = defaults;
      }
    }
    if (field.input === 'department') field.multiple = required(props.multiple);
    if (field.input === 'person') field.multiple = required(props.choice);
    if (field.input === 'address') field.multiple = required(props.needDetail);
    if (type === 'TableField') {
      const children = row?.children ?? props.children;
      if (Array.isArray(children) && children.length) {
        field.children = formFields(children, false);
        if (field.children.some((child) => child.input !== 'unavailable')) field.input = 'table';
      }
    }
    if (row && ['FormRelateField', 'CRMCustomerField', 'SignatureField'].includes(type)) {
      return [{ ...field, input: 'unavailable', suiteType: type, materials: nativeMaterials(row, type),
        reason: type === 'SignatureField' ? '请在钉钉签字' : '请在钉钉选择有权查看的档案' }];
    }
    if (!knownLabel || field.input === 'unavailable') {
      return [{ ...field, input: 'unavailable', reason: field.reason ?? '需在钉钉填写' }];
    }
    return [field];
  });
  // 只有整组都有可核对的唯一控件编号才可区分。同名附件不能按文件顺序猜测归属。
  const labels = new Set(fields.map((field) => field.name));
  const groups = new Map<string, ApplicationField[]>();
  for (const field of fields) {
    const group = groups.get(field.name) ?? [];
    group.push(field);
    groups.set(field.name, group);
  }
  for (const [label, group] of groups) {
    if (group.length < 2) continue;
    // 金额明细优先标明所属总额，避免申请金额和核准金额混在一起。
    const totals = group.map((field) => field.input === 'number' && /^其中[：:]/.test(label)
      ? fields.slice(0, fields.indexOf(field)).reverse().find((item) => item.input === 'number' && /总额/.test(item.name))?.name
      : undefined);
    const contextual = totals.every(Boolean) && new Set(totals).size === group.length;
    const names = group.map((_, index) => contextual ? `${totals[index]} · ${label}` : `${label}（第 ${index + 1} 项）`);
    const distinct = group.every((field) => field.input !== 'unavailable' && ids.has(field)) &&
      names.every((name) => !labels.has(name));
    group.forEach((field, index) => {
      if (distinct) {
        field.component = { id: ids.get(field)!, label };
        field.name = names[index]!;
      } else {
        field.input = 'unavailable';
        field.reason = '模板中有同名字段，需在钉钉区分';
      }
    });
  }
  return fields;
}

function fail(field: ApplicationField, reason: string): never {
  throw new Error('「' + field.name + '」' + reason + '。');
}

function date(value: string, withTime: boolean): string | undefined {
  const text = value.replace('T', ' ');
  const match = /^(\d{4})-(\d{2})-(\d{2})(?: (\d{2}):(\d{2}))?$/.exec(text);
  if (!match || Boolean(match[4]) !== withTime || Number(match[4] ?? 0) > 23 || Number(match[5] ?? 0) > 59) return;
  const day = new Date(text.slice(0, 10) + 'T00:00:00Z');
  if (Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === text.slice(0, 10)) return text;
}

function fieldValue(field: ApplicationField, raw: unknown, complete: boolean): ApplicationValue | undefined {
  if (raw === undefined || raw === '' || (Array.isArray(raw) && !raw.length)) {
    if (complete && field.required) fail(field, '为必填项');
    return;
  }
  const invalid = () => fail(field, '格式不正确');
  const input = field.input;
  if (input === 'overtime') return normalizeAttendanceTimes(raw, complete, '加班');
  if (input === 'leave') return normalizeLeaveValues(raw, complete);
  if (input === 'goout') return gooutValues(raw, field.goout!, complete);
  if (input === 'repair') return repairValues(raw, complete);
  if (input === 'image' || input === 'attachment') {
    const values = strings(raw);
    if (!values || values.length > field.fileLimit! || values.some((id) => !/^file:[a-f0-9-]{36}$/.test(id))) return invalid();
    return [...new Set(values)];
  }
  if (input === 'unavailable') fail(field, field.reason ?? '需在钉钉填写');
  if (input === 'table') {
    if (!Array.isArray(raw) || raw.length > (field.trip ? maxTripLegs : 100)) return invalid();
    return raw.map((row) => {
      const validated = checkValues(field.children!, row, complete);
      if (Object.values(validated).some((cell) => typeof cell !== 'string' && !strings(cell))) {
        return fail(field, '含需在钉钉填写的嵌套明细');
      }
      return validated as Record<string, string | string[]>;
    });
  }
  if (['range', 'multiple', 'address', 'person'].includes(input) || (input === 'department' && field.multiple)) {
    const sequence = strings(raw);
    if (!sequence) return invalid();
    const values = sequence.map((cell) => cell.trim());
    if (input === 'range') {
      if (values.length !== 2) return invalid();
      const times = values.map((cell) => cell === '' && !complete ? '' : date(cell, field.format?.endsWith('HH:mm') ?? false));
      if (times.some((time) => time === undefined) || (times[0] && times[1] && times[0] > times[1])) return invalid();
      return times as string[];
    }
    if (values.some((cell) => !cell || cell.length > 65_535)) return invalid();
    if (input === 'multiple' && values.some((cell) => !field.options?.includes(cell))) return fail(field, '包含模板中没有的选项');
    if (input === 'address' && (values.length !== (field.multiple ? 4 : 3))) return invalid();
    if (input === 'person' && !field.multiple && values.length !== 1) return invalid();
    return values;
  }
  if (input === 'number' && typeof raw === 'number' && Number.isFinite(raw)) raw = String(raw);
  if (typeof raw !== 'string' || raw.trim().length > 65_535) return invalid();
  const value = raw.trim();
  if (!value) {
    if (complete && field.required) fail(field, '为必填项');
    return;
  }
  if (input === 'number' && !/^-?\d+(?:\.\d+)?$/.test(value)) return invalid();
  if (input === 'select' && !field.options?.includes(value)) return fail(field, '须从钉钉模板的选项中选择');
  if (input === 'date' || input === 'datetime') return date(value, input === 'datetime') ?? invalid();
  if (input === 'half-day') {
    const time = attendanceTime(value);
    return time?.unit === 'halfDay' ? time.value : invalid();
  }
  if (input === 'related' && !/^[A-Za-z0-9_-]{1,160}$/.test(value)) return invalid();
  return value;
}

export function checkValues(fields: ApplicationField[], raw: unknown, complete = false): ApplicationValues {
  const input = object(raw);
  if (!input) throw new Error('表单值须为 JSON 对象。');
  for (const name of Object.keys(input)) {
    if (!fields.some((field) => field.name === name)) throw new Error('模板没有「' + name + '」字段。');
  }
  return Object.fromEntries(fields.flatMap((field) => {
    const value = fieldValue(field, Object.hasOwn(input, field.name) ? input[field.name] : undefined, complete);
    return value === undefined ? [] : [[field.name, value]];
  }));
}

export function fieldDefaults(fields: ApplicationField[], applicant: string, department?: { id: string; name: string }): ApplicationValues {
  return Object.fromEntries(fields.flatMap((field) => {
    if (field.defaultValue !== undefined) return [[field.name, field.defaultValue]];
    const name = field.name.replace(/\s/g, '');
    if (field.input === 'text' && /^(?:实际)?(?:申请人|发起人)(?:姓名)?$/.test(name)) return [[field.name, applicant]];
    if (field.input === 'person' && /^(?:申请人|发起人)$/.test(name)) return [[field.name, ['本人']]];
    if (department && /^(?:发起部门|所在部门|所属部门|申请部门|部门)$/.test(name)) {
      if (field.input === 'department') return [[field.name, field.multiple ? [department.name] : department.name]];
      if (field.input === 'text') return [[field.name, department.name]];
    }
    return [];
  }));
}
