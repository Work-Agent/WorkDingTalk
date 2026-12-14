export const applicationPrefix = 'dingtalk-oa://applications/';
export const maxTripLegs = 12;

export type ApplicationTemplate = { code: string; title: string; category: string };
export type ApplicationOption = { id: string; name: string };
export type ApplicationValue = string | string[] | Array<Record<string, string | string[]>>;
export type ApplicationValues = Record<string, ApplicationValue>;
export type AttendanceUnit = 'day' | 'halfDay' | 'hour';
export type OvertimeUnit = AttendanceUnit;
export type LeaveUnit = AttendanceUnit | 'halfHour' | 'limitHour';
export type LeaveSuite = {
  id: string;
  labels: [string, string];
  typeLabel: string;
  allowedCodes: string[];
};
export type LeaveOption = ApplicationOption & {
  unit: LeaveUnit;
  balance?: { amount: number; unit: '小时' | '天' };
  unavailable?: string;
};
export type LeavePreview = { name: string; from: string; to: string; amount: number; unit: '小时' | '天' };
export type AttendanceControl = { id: string; name: string };
export type GooutOption = { id: string; name: string; unit: AttendanceUnit; extension: Record<string, unknown> };
export type GooutSuite = {
  from: AttendanceControl; to: AttendanceControl; duration: AttendanceControl; unit: AttendanceUnit;
  category?: AttendanceControl; options: GooutOption[]; traveler?: AttendanceControl; travelerRequired: boolean;
};
export type RepairSuite = AttendanceControl & { format: string };
export type RepairPlan = { key: string; label: string; time: string };
export type TripControl = AttendanceControl & { alias: string };
export type TripSuite = {
  table: TripControl;
  days: TripControl;
  duration: TripControl;
  from: TripControl;
  to: TripControl;
  action: string;
};
export type TripReview = { field: string; days: number; durations: number[] };
export type AttendanceReview =
  | { type: 'goout'; amount: number; unit: '小时' | '天' }
  | { type: 'repair'; plans: RepairPlan[]; selected?: RepairPlan };

export function attendanceUnit(unit: LeaveUnit): AttendanceUnit {
  return unit === 'halfHour' || unit === 'limitHour' ? 'hour' : unit;
}
export type OvertimeControl = { key: string; label: string; bizAlias: string };
export type OvertimeSuite = {
  id: string;
  unit: OvertimeUnit;
  start: OvertimeControl;
  end: OvertimeControl;
  duration: OvertimeControl;
  partner?: OvertimeControl;
  table: OvertimeControl;
  date: OvertimeControl;
  dailyDuration: OvertimeControl;
  compensation?: OvertimeControl;
};
export type OvertimePreview = {
  unit: OvertimeUnit;
  amount: number;
  days: Array<{ date: string; from?: string; to?: string; amount: number }>;
  needsDaily: boolean;
  messages: string[];
  manualCompensation: boolean;
  compensation?: 'vacation' | 'charge';
  confirmed: boolean;
};
export type NativeMaterial = {
  name: string; required: boolean;
  input: 'text' | 'textarea' | 'date' | 'money' | 'select' | 'native' | 'lookup';
  options?: string[];
};
export type ApplicationField = {
  name: string;
  input: 'text' | 'textarea' | 'number' | 'date' | 'datetime' | 'range' | 'select' | 'multiple' | 'department'
    | 'person' | 'related' | 'address' | 'table' | 'half-day' | 'overtime' | 'leave' | 'goout' | 'repair' | 'image' | 'attachment' | 'unavailable';
  required: boolean;
  format?: string;
  endLabel?: string;
  options?: string[];
  multiple?: boolean;
  defaultValue?: ApplicationValue;
  children?: ApplicationField[];
  reason?: string;
  overtime?: OvertimeSuite;
  leave?: LeaveSuite;
  goout?: GooutSuite;
  repair?: RepairSuite;
  trip?: TripSuite;
  tripControl?: TripControl;
  fileLimit?: number;
  /** 同名控件按唯一 ID 写回，name 是页面与助手共用的区分名称。 */
  component?: { id: string; label: string };
  suiteType?: string;
  materials?: NativeMaterial[];
};
export type ApplicationForm = {
  template: ApplicationTemplate;
  applicant: string;
  organization?: string;
  departments: ApplicationOption[];
  department: string;
  fields: ApplicationField[];
  leaveTypes?: LeaveOption[];
};
export type ApplicationRouteNode = { key: string; name: string; required: boolean; role?: '审批人' | '抄送人'; defaults?: string[] };
export type ApplicationCandidate = { id: string; title: string; createdAt?: number };
export type ApplicationChoice = { value: string; label: string; createdAt?: number };
export type ApplicationDraft = ApplicationForm & {
  ref: string;
  revision: number;
  values: ApplicationValues;
  requestedPeople?: Record<string, string[]>;
  overtimeUnit?: OvertimeUnit;
  overtimePreview?: OvertimePreview;
  leavePreview?: LeavePreview;
  attendanceReview?: AttendanceReview;
  tripReview?: TripReview;
  fileNames?: Record<string, string>;
  fileTargets?: Record<string, string[]>;
  pendingFileIds?: string[];
  phase: 'linked' | 'external' | 'editing' | 'ready' | 'submitting' | 'submitted' | 'uncertain';
  review?: { source?: 'template'; lines: string[]; nodes: ApplicationRouteNode[]; people: Record<string, string[]> };
  candidates?: ApplicationCandidate[];
  instance?: { ref: string; title: string; id: string };
  message?: string;
};

export function nativeFields(fields: ApplicationField[]): ApplicationField[] {
  return fields.flatMap((field) => field.input === 'unavailable' || field.trip ? [field]
    : field.children ? nativeFields(field.children) : []);
}

export function blockingFields(fields: ApplicationField[]): ApplicationField[] {
  return fields.flatMap((field) => field.input === 'unavailable' && field.required ? [field]
    : field.required && field.children ? blockingFields(field.children) : []);
}

export function nativeHint(field: ApplicationField): string {
  if (field.trip) return '核对每段行程的城市、交通方式和起止时间，在钉钉商旅选择实际城市后提交。';
  switch (field.suiteType) {
    case 'open.com.dd.suite.icontract': return '在智能合同中选择签约主体、核对期限和金额，并上传待审合同。';
    case 'open.com.dd.suite.seal': return '在钉钉选择对应合同和印章，核对签署要求并上传用印文件。';
    case 'dingtalk.businessFinance.payment': return '在钉钉核对支付总额、收款方及发票。金额草稿不会发起付款。';
    case 'hrm.hire': return '在钉钉选择用人部门、员工类型，填写手机号并核对入职日期。';
    case 'hrm.termination': return '在钉钉核对实际申请人、离职原因和最后工作日。';
    case 'dingtalk.hrm.integratedSuite': return '在钉钉核对本人档案、变更项和生效日期。';
    case 'FormRelateField': case 'CRMCustomerField': return '在钉钉的「' + field.name + '」中搜索并选择有权查看的记录。名称仅供检索，不能代替档案。';
    case 'SignatureField': return '请由签字人在钉钉原表单中完成签名。';
    default: return '请在钉钉核对「' + field.name + '」。';
  }
}
