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
};
export type ApplicationForm = {
  template: ApplicationTemplate;
  applicant: string;
  departments: ApplicationOption[];
  department: string;
  fields: ApplicationField[];
  leaveTypes?: LeaveOption[];
};
export type ApplicationRouteNode = { key: string; name: string; required: boolean; role?: '审批人' | '抄送人'; defaults?: string[] };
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
  phase: 'editing' | 'ready' | 'submitting' | 'submitted' | 'uncertain';
  review?: { source?: 'template'; lines: string[]; nodes: ApplicationRouteNode[]; people: Record<string, string[]> };
  instance?: { ref: string; title: string; id: string };
  message?: string;
};

export function blockingFields(fields: ApplicationField[]): ApplicationField[] {
  return fields.flatMap((field) => field.input === 'unavailable' && field.required ? [field]
    : field.required && field.children ? blockingFields(field.children) : []);
}
