export const applicationPrefix = 'dingtalk-oa://applications/';

export type ApplicationTemplate = { code: string; title: string; category: string };
export type ApplicationOption = { id: string; name: string };
export type ApplicationValue = string | string[] | Array<Record<string, string | string[]>>;
export type ApplicationFileType = 'image' | 'attachment';
export type ApplicationFile = { id: string; name: string; image: boolean; field: string };
export type ApplicationValues = Record<string, ApplicationValue>;
export type ApplicationField = {
  name: string;
  input: 'text' | 'textarea' | 'number' | 'date' | 'datetime' | 'range' | 'select' | 'multiple' | 'department'
    | 'person' | 'related' | 'address' | 'table' | ApplicationFileType | 'unavailable';
  required: boolean;
  format?: string;
  endLabel?: string;
  options?: string[];
  multiple?: boolean;
  defaultValue?: ApplicationValue;
  children?: ApplicationField[];
  reason?: string;
};
export type ApplicationForm = {
  template: ApplicationTemplate;
  applicant: string;
  departments: ApplicationOption[];
  department: string;
  fields: ApplicationField[];
};
export type ApplicationRouteNode = { key: string; name: string; required: boolean; role?: '审批人' | '抄送人' };
export type ApplicationDraft = ApplicationForm & {
  ref: string;
  revision: number;
  values: ApplicationValues;
  files: ApplicationFile[];
  requestedPeople?: Record<string, string[]>;
  phase: 'editing' | 'ready' | 'submitting' | 'submitted' | 'uncertain';
  review?: { lines: string[]; nodes: ApplicationRouteNode[]; people: Record<string, string[]> };
  instance?: { ref: string; title: string; id: string };
  message?: string;
};

export function blockingFields(fields: ApplicationField[]): ApplicationField[] {
  return fields.flatMap((field) => field.input === 'unavailable' && field.required ? [field]
    : field.required && field.children ? blockingFields(field.children) : []);
}

export function isFileField(field: ApplicationField): field is ApplicationField & { input: ApplicationFileType } {
  return field.input === 'image' || field.input === 'attachment';
}

export const applicationImageAccept = '.jpg,.jpeg,.png,.gif,.webp,.bmp';

export function compatibleFileFields(fields: ApplicationField[], image: boolean) {
  return fields.filter((field) => field.input === 'attachment' || (image && field.input === 'image'));
}
