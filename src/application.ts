import { verifyTravelEntry } from './application-native.js';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { PluginScope } from '@work-studio/sdk';
import { normalizeTemplate } from './batch.js';
import { DingTalkReader, object } from './dws.js';
import { organizationChoices, resolveOrganizationPerson, verifyChoice, type OrganizationPerson } from './dingtalk-people.js';
import { employeeApprovalSources, readEmployeeApproval, records } from './live-data.js';
import { applicationPrefix, blockingFields, nativeFields, type ApplicationCandidate, type ApplicationChoice, type ApplicationDraft, type ApplicationField, type ApplicationForm, type ApplicationOption,
  type ApplicationRouteNode, type ApplicationTemplate, type ApplicationValue, type ApplicationValues, type AttendanceReview,
  type LeavePreview, type LeaveSuite } from './application-contract.js';
import { overtimeArgs, overtimeConfirmation, overtimeWindow, packOvertime, readOvertimeQuote, readOvertimeRule,
  type OvertimeQuote, type OvertimeRule } from './application-overtime.js';
import { leaveTemplateApprovers } from './application-leave-route.js';
import { leaveChoices, leaveDuration, leaveRange } from './application-leave.js';
import { checkValues, fieldDefaults, formFields, required } from './application-fields.js';
import { gooutRequest, gooutReview, repairPlans, repairWire } from './application-attendance.js';
import { compatibleFileFields, conversationFiles, discardApplicationFile, fileDestination, isFileField, stageApplicationFile, uploadApplicationFile,
  type ApplicationUpload, type FileField, type StagedFile, type UploadType } from './application-files.js';
import { tripPreview } from './application-trip.js';

type Account = { profile: string; corpId: string; corpName: string; userId: string };
type Employee = { name: string; departments: ApplicationOption[]; defaultDepartment: string };
type WireValue = { name: string; value: string | number; id?: string; extValue?: string };
type OvertimeReview = { key: string; rule: OvertimeRule; quote: OvertimeQuote; wire?: WireValue };
type Submission = { processCode: string; deptId: number; formComponentValues: WireValue[];
  targetSelectActioners?: Array<{ actionerKey: string; actionerStaffIds: string[] }> };
type DraftFile = StagedFile & { field?: string; receipt?: ApplicationUpload };
type ApplicationFiles = {
  tempDir: string;
  resolveInput(token: string): string;
  upload(profile: string, type: UploadType, path: string, name: string): Promise<unknown>;
};
type DraftEntry = { owner: string; expires: number; view: ApplicationDraft; expiryTimer?: NodeJS.Timeout;
  intent?: { request: Submission; stamp: string }; overtime?: OvertimeReview;
  choices: Map<string, OrganizationPerson>;
  externalAt?: number;
  files: Map<string, DraftFile>; fileVersion: number };

const lifetime = 30 * 60_000;
const validCode = /^PROC-[A-Za-z0-9_-]+$/;
const validIdentity = /^[A-Za-z0-9_-]{1,160}$/;
const separateReimbursement = /报销|鑫支出/;

class ApplicationClient extends DingTalkReader {
  account() { return this.json(['auth', 'status', '--readonly']); }
  forms(profile: string, cursor: string) {
    return this.json(['oa', 'approval', 'list-forms', '--cursor', cursor, '--limit', '100', '--profile', profile]);
  }
  schema(profile: string, code: string) {
    return this.json(['oa', 'approval', 'form-schema', '--process-code', code, '--profile', profile]);
  }
  self(profile: string) {
    return this.json(['contact', 'user', 'get-self', '--profile', profile]);
  }
  searchPerson(profile: string, name: string, dimension = 'name') {
    return this.json(['aisearch', 'person', '--query', name, '--dimension', dimension, '--profile', profile]);
  }
  person(profile: string, id: string) {
    return this.json(['contact', 'user', 'get', '--ids', id, '--profile', profile]);
  }
  instance(profile: string, id: string) {
    return this.detail(id, profile);
  }
  attendanceForms(profile: string, type: 'overtime' | 'leave' | 'travel' | 'repair-check' | 'out') {
    return this.json(['attendance', '+get-approve-template', '--type', type, '--profile', profile]);
  }
  contractForms(profile: string) {
    return this.json(['contract', 'process-templates', '--profile', profile]);
  }
  leaveProcess(profile: string, code: string) {
    return this.json(['oa', 'approval', 'template', 'detail', '--process-code', code, '--profile', profile]);
  }
  department(profile: string, id: string) {
    return this.json(['contact', 'dept', 'get-info', '--dept', id, '--profile', profile]);
  }
  labelMembers(profile: string, id: string) {
    return this.json(['contact', 'label', 'list-members', '--id', id, '--profile', profile]);
  }
  leaveTypes(profile: string) {
    return this.json(['attendance', 'approve', 'leave-types', '--profile', profile]);
  }
  calculateLeave(profile: string, code: string, start: string, end: string) {
    return this.json(['attendance', 'approve', 'leave-duration', '--leave-code', code, '--start', start, '--end', end, '--profile', profile]);
  }
  checkLeave(profile: string, processCode: string, code: string, start: string, end: string, days: number, hours: number) {
    return this.json(['attendance', 'approve', 'leave-check', '--leave-code', code, '--process-code', processCode,
      '--start', start, '--end', end, '--duration-day', String(days), '--duration-hour', String(hours), '--profile', profile]);
  }
  overtimeRule(profile: string, userId: string, date: string) {
    return this.json(['attendance', '+get-complex-overtime-setting', '--users', userId, '--work-date', date, '--profile', profile]);
  }
  calculateAttendanceDuration(profile: string, args: string[]) {
    return this.json(['attendance', '+calculate-approve-duration', ...args, '--profile', profile]);
  }
  supplyPlans(profile: string, time: string) {
    return this.json(['attendance', 'approve', 'supply-plans', '--time', time, '--profile', profile]);
  }
  checkSupply(profile: string, time: number) {
    return this.json(['attendance', 'approve', 'supply-check', '--timestamp', String(time), '--profile', profile], false,
      (result) => object(result.data ?? result.result ?? result)?.qualify === false);
  }
  checkTravelers(profile: string, start: string, end: string, travelers: string[], hourly: boolean) {
    return this.json(['attendance', '+check-companion-schedules', '--approve-type', '2', '--starts', start, '--ends', end,
      '--principal-users', travelers.join(','), '--duration-unit', hourly ? 'HOUR' : 'DAY', '--profile', profile]);
  }
  upload(profile: string, type: UploadType, path: string, name: string) {
    return this.json(['oa', 'approval', type, 'upload', '--file', path, '--profile', profile,
      ...(type === 'attachment' ? ['--file-name', name] : [])], true);
  }
  forecast(profile: string, { processCode, deptId, formComponentValues }: Submission) {
    return this.json(['oa', 'approval', 'forecast-process', '--profile', profile, '--request',
      JSON.stringify({ processCode, deptId, formComponentValues: [formComponentValues] })]);
  }
  create(profile: string, request: Submission) {
    return this.json(['oa', 'approval', 'create-instance', '--yes', '--profile', profile,
      '--request', JSON.stringify(request)], true);
  }
}

type Client = Pick<ApplicationClient, 'detail' | 'list' | 'account' | 'forms' | 'schema' | 'self' | 'searchPerson' | 'person' | 'forecast' | 'create' | 'instance' | 'contractForms' | 'attendanceForms' | 'overtimeRule' | 'calculateAttendanceDuration'
  | 'leaveTypes' | 'calculateLeave' | 'checkLeave' | 'leaveProcess' | 'department' | 'labelMembers' | 'supplyPlans' | 'checkSupply' | 'checkTravelers'>;

function catalogTemplate(value: unknown): ApplicationTemplate {
  const row = object(value);
  if (typeof row?.processCode !== 'string' || !validCode.test(row.processCode) || typeof row.processName !== 'string'
    || !row.processName.trim()) throw new Error('钉钉返回的审批模板标识不完整。');
  return { code: row.processCode, title: row.processName, category: String(row.dirName ?? '') };
}

function getEmployee(response: unknown, account: Account): Employee {
  const row = records(response).find((item) => item.corpId === account.corpId && (item.orgUserId ?? item.userId) === account.userId
    && Array.isArray(item.depts));
  const departments = new Map<string, ApplicationOption>();
  let primary = '';
  for (const dept of Array.isArray(row?.depts) ? row.depts : []) {
    const entry = object(dept);
    const id = String(entry?.deptId ?? '');
    const name = String(entry?.deptName ?? '');
    if (!/^\d+$/.test(id) || !Number.isSafeInteger(Number(id)) || !name) continue;
    departments.set(id, { id, name });
    if ([entry?.primary, entry?.main, entry?.isMain, entry?.isPrimary].some(required)) primary = id;
  }
  const name = String(row?.orgUserName ?? '');
  if (!name || !departments.size) throw new Error('无法核验当前钉钉账号的本人和所属部门。');
  return { name, departments: [...departments.values()],
    defaultDepartment: primary || (departments.size === 1 ? departments.keys().next().value! : '') };
}

function matchingDepartment(departments: ApplicationOption[], name: string): ApplicationOption {
  if (!name) throw new Error('请选择本次发起申请的部门。');
  const choices = departments.filter((item) => item.id === name || item.name === name);
  if (choices.length !== 1) throw new Error('请从已核验的部门中选择「' + name + '」。');
  return choices[0]!;
}

function routeFrom(response: unknown, owner: Account, code: string) {
  const result = records(response).find((row) => row.forecastSuccess === true && Array.isArray(row.workflowActivityRuleVOs));
  if (result && ((result.userId !== undefined && result.userId !== owner.userId)
    || (result.corpId !== undefined && result.corpId !== owner.corpId)
    || (result.processCode !== undefined && result.processCode !== code))) {
    throw new Error('审批路径与当前组织、发起人或模板不一致，请重新核对。');
  }
  const rows = result?.workflowActivityRuleVOs as unknown[] | undefined;
  if (!rows?.length) throw new Error('钉钉未返回成功的流程预测。');
  const nodes: ApplicationRouteNode[] = [];
  const lines: string[] = [];
  const stamps: unknown[] = [];
  for (const raw of rows) {
    const row = object(raw);
    const actor = object(row?.workflowActor);
    const name = String(row?.activityName ?? '');
    const type = String(row?.activityType ?? actor?.actorType ?? '');
    const participants = Array.isArray(row?.activityActioners) ? row.activityActioners.map(object) : [];
    const people = participants.map((person) => [String(person?.emplId ?? person?.userId ?? ''),
      String(person?.name ?? person?.userName ?? person?.emplId ?? person?.userId ?? '')]);
    if (required(row?.targetSelect) || type === 'target_select') {
      const key = String(actor?.actorKey ?? '');
      const mandatory = actor?.required !== false && actor?.required !== 'false';
      // Some forecasts mark an existing default CC as optional but supply no rule key to override it.
      if (!key && !mandatory && actor?.actorType === 'notifier' && name && people.length && people.every(([id, label]) => id && label)) {
        lines.push(name + ' · ' + people.map(([, label]) => label).join('、'));
        stamps.push([row?.activityId, name, type, people]);
        continue;
      }
      if (!key || nodes.some((node) => node.key === key)) throw new Error('钉钉返回的自选节点无法核验。');
      const node: ApplicationRouteNode = { key, name: name || '自选节点', required: mandatory };
      if (actor?.actorType === 'approver') node.role = '审批人';
      if (actor?.actorType === 'notifier') {
        node.role = '抄送人';
        if (!mandatory && people.length && people.every(([id, label]) => id && label)) node.defaults = people.map(([, label]) => label!);
      }
      nodes.push(node);
      stamps.push([row?.activityId, type, node]);
      continue;
    }
    if (/approv|notif/i.test(type + ' ' + String(actor?.actorType ?? '')) && (!people.length || people.some(([id]) => !id))) {
      throw new Error('钉钉未能确认审批或抄送节点的处理人。');
    }
    if (name) lines.push(name + (people.length ? ' · ' + people.map(([, label]) => label).join('、') : ''));
    stamps.push([row?.activityId, name, type, people]);
  }
  if (!lines.length && !nodes.length) throw new Error('钉钉未返回可核对的流程节点。');
  return { lines, nodes, stamps };
}

export function makeApplications(client: Client, created: (item: NonNullable<ApplicationDraft['instance']>) => void,
  fileAccess?: ApplicationFiles) {
  const drafts = new Map<string, DraftEntry>();
  const departmentChoices = new Map<string, string>();

  async function account(): Promise<Account> {
    const info = await client.account();
    if (info.authenticated !== true || typeof info.corp_id !== 'string' || typeof info.user_id !== 'string'
      || !validIdentity.test(info.corp_id) || !validIdentity.test(info.user_id)) {
      throw new Error('请先在插件中完成钉钉授权。');
    }
    return { profile: info.corp_id + ':' + info.user_id, corpId: info.corp_id, corpName: typeof info.corp_name === 'string' ? info.corp_name : '', userId: info.user_id };
  }

  async function readCatalog(owner: Account) {
    const templates = new Map<string, ApplicationTemplate>();
    const seen = new Set<string>();
    let cursor = '0';
    while (!seen.has(cursor)) {
      seen.add(cursor);
      const result = object((await client.forms(owner.profile, cursor)).result);
      if (!Array.isArray(result?.processCodeList) || typeof result.hasMore !== 'boolean') break;
      for (const row of result.processCodeList) {
        const template = catalogTemplate(row);
        if (!separateReimbursement.test(template.title)) templates.set(template.code, template);
      }
      if (!result.hasMore) return [...templates.values()];
      cursor = String(result.nextCursor ?? '');
      if (!/^\d+$/.test(cursor)) break;
    }
    throw new Error('钉钉模板列表未读完，请重新读取。');
  }

  async function formFor(owner: Account, code: string, includeLeaveTypes = true): Promise<ApplicationForm> {
    if (!validCode.test(code)) throw new Error('请从钉钉返回的可用模板中选择。');
    const template = (await readCatalog(owner)).find((item) => item.code === code);
    if (!template) throw new Error('该模板不在当前账号的钉钉发起列表，请刷新并核对发起权限。');
    const [employeeResponse, schemaResponse] = await Promise.all([
      client.self(owner.profile), client.schema(owner.profile, code),
    ]);
    const employee = getEmployee(employeeResponse, owner);
    const schema = object(schemaResponse.result);
    if (!schema || (schema.processCode !== undefined && schema.processCode !== code)
      || separateReimbursement.test(String(schema.processName ?? ''))) throw new Error('无法核对钉钉模板。');
    const previous = departmentChoices.get(owner.profile);
    const fields = formFields(schema.content);
    const leave = fields.find(({input}) => input === 'leave')?.leave;
    const types = leave && includeLeaveTypes ? (await availableLeave(owner, leave)).map(({ option }) => option) : undefined;
    return { template, applicant: employee.name, organization: owner.corpName, departments: employee.departments,
      department: employee.departments.some((item) => item.id === previous) ? previous! : employee.defaultDepartment,
      fields, ...(types ? { leaveTypes: types } : {}) };
  }

  async function discardFiles(entry: DraftEntry) {
    const files = [...entry.files.values()];
    entry.files.clear();
    await Promise.allSettled(files.map(discardApplicationFile));
  }

  async function discardDraft(ref: string, entry: DraftEntry) {
    drafts.delete(ref);
    clearTimeout(entry.expiryTimer);
    await discardFiles(entry);
  }

  function cleanExpired() {
    for (const [ref, entry] of drafts) {
      if (entry.expires <= Date.now() && entry.view.phase !== 'submitting') void discardDraft(ref, entry);
    }
  }

  function draftFor(ref: string, owner: Account): DraftEntry {
    cleanExpired();
    const entry = drafts.get(ref);
    if (!entry || entry.owner !== owner.profile) throw new Error('申请已取消、过期，或钉钉账号已切换。');
    return entry;
  }

  function draftChange(entry: DraftEntry, revision: unknown, phases: ApplicationDraft['phase'][]) {
    if (!phases.includes(entry.view.phase) || entry.view.revision !== revision) {
      throw new Error('申请状态已更新，请重新打开表单。');
    }
  }

  function fileIds(values: ApplicationValues, field: string): string[] {
    return (values[field] as string[] | undefined) ?? [];
  }

  function fileSelections(fields: FileField[], values: ApplicationValues, files: DraftEntry['files']) {
    return fields.map((field) => {
      const ids = fileIds(values, field.name);
      const selected = ids.map((id) => {
        const file = files.get(id);
        if (!file || file.field !== field.name) throw new Error('请从此草稿重新添加「' + field.name + '」。');
        return file;
      });
      return { field, ids, selected };
    });
  }

  function checkFieldFileLimit(entry: DraftEntry, field: FileField) {
    if (fileIds(entry.view.values, field.name).length >= field.fileLimit!) {
      throw new Error('「' + field.name + '」最多可添加 ' + field.fileLimit + ' 个文件。');
    }
  }

  function checkFileLimit(entry: DraftEntry, field?: FileField) {
    if (entry.files.size >= 100) throw new Error('当前草稿最多可添加 100 个文件。');
    if (field) checkFieldFileLimit(entry, field);
  }

  function updateDraftFiles(entry: DraftEntry, update: Partial<ApplicationDraft>) {
    entry.fileVersion++;
    entry.intent = undefined;
    entry.view = { ...entry.view, ...update, phase: 'editing' };
  }

  function addDraftFile(entry: DraftEntry, field: FileField | undefined, file: StagedFile) {
    const id = 'file:' + randomUUID();
    const targets = compatibleFileFields(entry.view.fields.filter(isFileField), file.name, file.size).map(({ name }) => name);
    entry.files.set(id, { ...file, field: field?.name });
    updateDraftFiles(entry, {
      ...(field ? { values: { ...entry.view.values, [field.name]: [...fileIds(entry.view.values, field.name), id] } }
        : { pendingFileIds: [...(entry.view.pendingFileIds ?? []), id] }),
      fileNames: { ...entry.view.fileNames, [id]: file.name },
      fileTargets: { ...entry.view.fileTargets, [id]: targets },
    });
    return { id, name: file.name, targets };
  }

  async function resolvePerson(owner: Account, view: ApplicationDraft, name: string) {
    if (name === '本人' || name === '我') return { id: owner.userId, name: view.applicant };
    const choice = draftFor(view.ref, owner).choices.get(name);
    if (choice) return verifyChoice(client, owner, choice);
    if (name === view.applicant || name.includes('【')) throw new Error('请点「选人」核对同名员工，如指定自己请填写「本人」。');
    return { id: await resolveOrganizationPerson(client, owner, name), name };
  }

  async function personIds(owner: Account, view: ApplicationDraft, names: string[]) {
    const ids = (await Promise.all(names.map((name) => resolvePerson(owner, view, name)))).map(({ id }) => id);
    if (new Set(ids).size !== ids.length) throw new Error('同一人员重复出现，请核对所选人员。');
    return ids;
  }

  // 详情返回单号不代表员工可见。同一次核对内去重，预览、确认和上传后分别重新核验。
  async function checkRelations(owner: Account, fields: ApplicationField[], values: ApplicationValues) {
    const ids = new Set<string>();
    function collect(columns: ApplicationField[], row: ApplicationValues) {
      for (const field of columns) {
        if (!Object.hasOwn(row, field.name)) continue;
        const value = row[field.name];
        if (field.input === 'related' && typeof value === 'string') ids.add(value);
        if (field.input === 'table' && field.children && Array.isArray(value)) {
          for (const item of value) if (typeof item === 'object') collect(field.children, item);
        }
      }
    }
    collect(fields, values);
    for (const id of ids) await readEmployeeApproval(client, owner.profile, id);
  }

  async function wireValues(owner: Account, view: ApplicationDraft, form: ApplicationForm, fields: ApplicationField[], values: ApplicationValues,
    fileValues: ReadonlyMap<string, string>): Promise<WireValue[]> {
    const wire = async (field: ApplicationField, value: ApplicationValue): Promise<string> => {
      if (field.input === 'person') return JSON.stringify(await personIds(owner, view, value as string[]));
      if (field.input === 'department') {
        const resolve = (name: string) => matchingDepartment(form.departments, name).id;
        return Array.isArray(value) ? JSON.stringify((value as string[]).map(resolve)) : resolve(value);
      }
      if (field.input === 'table') return JSON.stringify(await Promise.all((value as Array<Record<string, string | string[]>>)
        .map((row) => wireValues(owner, view, form, field.children!, row, fileValues))));
      if (isFileField(field)) return fileValues.get(field.name)!;
      return typeof value === 'string' ? value : JSON.stringify(value);
    };
    return Promise.all(fields.filter(({ name, input, trip }) => !trip && !['overtime', 'leave', 'goout', 'repair'].includes(input)
      && Object.hasOwn(values, name)).filter((field) => !isFileField(field) || fileValues.has(field.name)).map(async (field) => ({
      ...(field.component ? { id: field.component.id, name: field.component.label }
        : field.tripControl ? { id: field.tripControl.id, name: field.name } : { name: field.name }),
      value: await wire(field, values[field.name]!),
    })));
  }

  async function availableLeave(owner: Account, suite: LeaveSuite) {
    const choices = leaveChoices(await client.leaveTypes(owner.profile), suite);
    if (!choices.length) throw new Error('当前账号没有可用于此模板的假种。');
    return choices;
  }

  async function reviewLeave(owner: Account, processCode: string, suite: LeaveSuite, value: unknown) {
    const range = leaveRange(value, await availableLeave(owner, suite));
    const { id, name, unit } = range.choice.option;
    const result = await client.calculateLeave(owner.profile, id, range.start, range.end);
    const duration = leaveDuration(result, owner.corpId, range.choice);
    const checked = await client.checkLeave(owner.profile, processCode, id, range.startCheck, range.endCheck, duration.days, duration.hours);
    if (checked.success !== true) {
      throw new Error(typeof checked.errorMsg === 'string' ? checked.errorMsg : '钉钉未通过请假校验。');
    }
    const wire: WireValue = { id: suite.id, name: JSON.stringify(suite.labels),
      value: JSON.stringify([range.start, range.end, duration.amount, unit, name, suite.typeLabel]),
      extValue: JSON.stringify({ ...result, key: id, leaveParams: [owner.corpId, id, range.start, range.end, null] }) };
    const leavePreview: LeavePreview = { name, from: range.start, to: range.end, amount: duration.amount, unit: duration.unit };
    return { wire, leavePreview, durations: [duration.days, duration.hours], leaveCode: id };
  }

  async function verify(owner: Account, view: ApplicationDraft, selectedPeople: unknown, files: DraftEntry['files'], overtime?: OvertimeReview) {
    const current = await formFor(owner, view.template.code, false);
    if (current.applicant !== view.applicant || current.template.title !== view.template.title
      || JSON.stringify(current.fields) !== JSON.stringify(view.fields)) throw new Error('钉钉模板或账号资料已更新，请重新填写。');
    if (blockingFields(current.fields).length) throw new Error('这份申请含需要在钉钉处理的必填字段。');
    const dept = matchingDepartment(current.departments, view.department);
    const values = checkValues(current.fields, view.values, true);
    await checkRelations(owner, current.fields, values);
    const selections = fileSelections(current.fields.filter(isFileField), values, files);
    const fileValues = new Map(selections.flatMap(({ field, selected }) =>
      selected.length && selected.every((file) => file.receipt !== undefined)
        ? [[field.name, JSON.stringify(selected.map(({ receipt }) => receipt))] as const] : []));
    const formComponentValues = await wireValues(owner, view, current, current.fields, values, fileValues);
    const tripFields = current.fields.filter((field) => field.trip);
    if (tripFields.length > 1) throw new Error('当前钉钉模板有多个商旅行程控件，无法核对。');
    const trip = tripFields[0] && await tripPreview(tripFields[0], values,
      (args) => client.calculateAttendanceDuration(owner.profile, args));
    const tripReview = trip?.review;
    if (trip) formComponentValues.push(...trip.wire);
    const suite = current.fields.find((field) => field.input === 'overtime');
    if (suite) {
      const range = overtimeWindow(values[suite.name]);
      const rule = await currentOvertimeRule(owner, range.dates[0]);
      if (current.fields.filter((field) => field.input === 'overtime').length !== 1 ||
        !overtime?.wire || overtime.key !== windowKey(suite, range) || overtime.rule.stamp !== rule.stamp) {
        throw new Error('加班时间或考勤规则已更新，请重新计算和确认。');
      }
      formComponentValues.unshift(overtime.wire);
    }
    const leaveFields = current.fields.filter((field) => field.input === 'leave');
    if (leaveFields.length > 1) throw new Error('该模板包含多个请假套件，请在钉钉填写。');
    const leaveField = leaveFields[0];
    const leave = leaveField && await reviewLeave(owner, current.template.code, leaveField.leave!, values[leaveField.name]);
    if (leave) formComponentValues.unshift(leave.wire);
    const leavePreview = leave?.leavePreview;
    const attendanceFields = current.fields.filter((field) => field.goout || field.repair);
    if (attendanceFields.length > 1) throw new Error('该模板包含多个外出或补卡套件。');
    const attendance = attendanceFields[0];
    let attendanceReview: AttendanceReview | undefined;
    let goout: ReturnType<typeof gooutReview> | undefined;
    if (attendance?.goout) {
      const range = gooutRequest(values[attendance.name] as string[], attendance.goout);
      const travelers = await Promise.all(range.travelers.map((name) => resolvePerson(owner, view, name)));
      if (new Set(travelers.map(({ id }) => id)).size !== travelers.length) throw new Error('同行人重复，请重新核对。');
      if (travelers.length) {
        const checked = await client.checkTravelers(owner.profile, range.startArg, range.endArg, travelers.map(({id}) => id), range.unit === 'hour');
        const result = object(object(checked.data ?? checked.result ?? checked)?.value ?? checked.data ?? checked.result ?? checked);
        if (result?.valid !== true) throw new Error([result?.title, result?.alertInfo].filter(value => typeof value === 'string').join('。') || '钉钉未确认同行人的排班。');
      }
      goout = gooutReview(attendance.goout, range, await client.calculateAttendanceDuration(owner.profile, range.args), travelers);
      attendanceReview = goout.review;
      formComponentValues.unshift(...goout.wire);
    } else if (attendance?.repair) {
      const [time, selected] = values[attendance.name] as [string, string];
      const plans = repairPlans(await client.supplyPlans(owner.profile, time));
      if (!plans.length) return { attendanceReview, leavePreview, message: '钉钉未找到该时间可补卡的班次。' };
      const plan = plans.find(({view}) => view.key === selected);
      attendanceReview = { type: 'repair', plans: plans.map(({view}) => view), selected: plan?.view };
      if (!plan) return { attendanceReview, leavePreview, message: '请选择并核对钉钉返回的班次，再预览审批路径。' };
      const checked = await client.checkSupply(owner.profile, plan.time);
      const result = object(checked.data ?? checked.result ?? checked);
      if (result?.qualify !== true) {
        return { attendanceReview, leavePreview,
          message: [result?.title, result?.desc].filter(value => typeof value === 'string').join('。') || '钉钉未确认补卡资格。' };
      }
      formComponentValues.unshift(repairWire(attendance.repair, plan));
    }
    const request: Submission = { processCode: current.template.code, deptId: Number(dept.id), formComponentValues };
    let route;
    let forecast: Record<string, unknown> | undefined;
    try {
      forecast = await client.forecast(owner.profile, request);
      if (trip) {
        const result = object(forecast.result);
        if (result?.userId !== owner.userId || result?.processCode !== current.template.code) {
          throw new Error('钉钉返回的审批路径与当前申请不匹配。');
        }
        if (!Array.isArray(result.workflowActivityRuleVOs) || !result.workflowActivityRuleVOs.some((raw) => {
          const row = object(raw);
          return object(row?.workflowActor)?.actorType === 'approver' || row?.activityType === 'target_approval';
        })) throw new Error('钉钉未返回可核对的审批人。');
      }
      route = routeFrom(forecast, owner, request.processCode);
    } catch (error) {
      if (!leave || !leaveField) {
        if (tripReview) return { tripReview, message: '行程时长已由钉钉核算，审批路径尚未核对。' };
        if (attendanceReview) return { attendanceReview, leavePreview, message: error instanceof Error ? error.message : '钉钉未返回实时审批路径。' };
        throw error;
      }
      const result = object(forecast?.result);
      if (result?.forecastSuccess === false && result.processCode === request.processCode &&
        result.userId === owner.userId && result.processId != null) {
        try {
          const detail = await client.leaveProcess(owner.profile, request.processCode);
          const current = records(detail.data).find((item) => item.processCode === request.processCode && item.processId === result.processId &&
            typeof item.processConfig === 'string');
          const lines = await leaveTemplateApprovers(client, owner, current?.processConfig, dept.id, leaveField.leave!.id, leave.durations);
          const review = { lines, nodes: [], people: {}, source: 'template' as const };
          return { leavePreview, review, message: '审批人按钉钉当前模板与通讯录核对。钉钉尚未返回实时审批路径，此申请可核对。' };
        } catch (fallbackError) {
          const cause = fallbackError instanceof Error ? fallbackError.message : '未取得可核对的模板规则。';
          return { leavePreview, message: '请假时长已由钉钉核算，审批人待核对。' + cause };
        }
      }
      const cause = error instanceof Error ? error.message : '未取得流程预测。';
      return { leavePreview, message: '请假时长已由钉钉核算，审批人待核对。' + cause };
    }
    const saved = object(selectedPeople) ?? {};
    const suggestions = view.requestedPeople ?? {};
    const people: Record<string, string[]> = Object.fromEntries(route.nodes.map((node) => {
      const alias = node.role && route.nodes.filter(({ role }) => node.role === role).length === 1 ? node.role : undefined;
      const key = Object.hasOwn(suggestions, node.name) ? node.name : alias;
      const entry = Object.hasOwn(saved, node.key) ? saved[node.key] : key && Object.hasOwn(suggestions, key) ? suggestions[key] : undefined;
      if (entry === undefined) return [node.key, []];
      if (!Array.isArray(entry) || entry.length > 20 || !entry.every((cell) => typeof cell === 'string' && cell.trim() && cell.length <= 100)) {
        throw new Error('「' + node.name + '」的处理人格式无效。');
      }
      return [node.key, [...new Set(entry.map((cell: string) => cell.trim()))]];
    }));
    const missing = route.nodes.some((node) => node.required && !people[node.key]?.length);
    const review = { lines: route.lines, nodes: route.nodes, people };
    if (missing) return { review, leavePreview, attendanceReview };
    if (route.nodes.length) {
      try {
        request.targetSelectActioners = (await Promise.all(route.nodes.map(async ({ key }) => ({
          actionerKey: key, actionerStaffIds: await personIds(owner, view, people[key]!),
        })))).filter(({ actionerStaffIds }) => actionerStaffIds.length);
      } catch (error) {
        return { review, leavePreview, attendanceReview, message: error instanceof Error ? error.message : '无法核验自选处理人。' };
      }
    }
    // The forecast accepts the itinerary fields, while native submission also needs merchant city records.
    if (tripReview) return { review, tripReview };
    const stableRequest = { ...request, formComponentValues: formComponentValues.filter(({ id, name }) => !selections.some(({ field }) =>
      field.component ? field.component.id === id : field.name === name)).map((field) =>
      field === leave?.wire || field.id === attendance?.goout?.duration.id && goout
        ? { id: field.id, name: field.name, value: field.value } : field) };
    const stamp = JSON.stringify([stableRequest, dept.name, route.stamps, review.people, overtime?.rule.stamp,
      leave && [leave.leaveCode, leave.durations], goout?.stamp, selections.map(({ field, ids }) => [field.name, ids])]);
    return { review, leavePreview, attendanceReview, intent: { request, stamp } };
  }

  function change(view: ApplicationDraft, form: ApplicationForm, raw: unknown, department: string) {
    const dept = matchingDepartment(form.departments, department);
    const values = checkValues(form.fields, raw);
    const previous = view.departments.find(({ id }) => id === view.department);
    const defaults = fieldDefaults(form.fields, form.applicant, dept);
    const oldDefaults = fieldDefaults(form.fields, form.applicant, previous);
    for (const [name, value] of Object.entries(defaults)) {
      if (dept.id !== previous?.id && JSON.stringify(values[name]) === JSON.stringify(oldDefaults[name])) values[name] = value;
    }
    return { ...view, department: dept.id, values, message: undefined, phase: 'editing' as const, revision: view.revision + 1 };
  }

  function windowKey(field: ApplicationField, range: ReturnType<typeof overtimeWindow>) {
    return JSON.stringify([field.overtime, range.start, range.end]);
  }

  async function currentOvertimeRule(owner: Account, date: string) {
    return readOvertimeRule(await client.overtimeRule(owner.profile, owner.userId, date), owner.userId);
  }

  async function previewOvertime(owner: Account, view: ApplicationDraft, field: ApplicationField,
    previous: OvertimeReview | undefined, selection: unknown): Promise<OvertimeReview | undefined> {
    checkValues(view.fields, view.values, true);
    const suite = field.overtime!;
    const range = overtimeWindow(view.values[field.name]);
    const rule = await currentOvertimeRule(owner, range.dates[0]);
    view.overtimeUnit = rule.unit;
    view.review = undefined;
    view.overtimePreview = undefined;
    if (rule.unit !== range.unit) {
      view.values[field.name] = range.dates;
      view.message = '已按你的钉钉考勤组切换加班单位，请核对起止时间后重新计算。';
      return;
    }
    const key = windowKey(field, range);
    if (previous?.key !== key || previous.rule.stamp !== rule.stamp || selection === undefined) {
      const quote = readOvertimeQuote(await client.calculateAttendanceDuration(owner.profile, overtimeArgs(range)), range.unit);
      view.overtimePreview = quote.preview;
      return { key, rule, quote };
    }
    if (previous.wire) {
      view.overtimePreview = previous.quote.preview;
      return previous;
    }
    const confirmation = overtimeConfirmation(selection, previous.quote);
    const quote = readOvertimeQuote(await client.calculateAttendanceDuration(owner.profile, overtimeArgs(range, confirmation)), range.unit);
    const previousDays = previous.quote.preview.days;
    const matchesDays = quote.preview.days.length === previousDays.length && quote.preview.days.every(({date, amount}, index) =>
      date === previousDays[index]?.date && Math.abs(amount - confirmation.amounts[index]!) <= 0.000001);
    if (Math.abs(quote.preview.amount - confirmation.total) > 0.000001 || !matchesDays ||
      (quote.preview.manualCompensation && !confirmation.compensation) ||
      JSON.stringify(previous.quote.preview.messages) !== JSON.stringify(quote.preview.messages)) {
      view.overtimePreview = quote.preview;
      view.message = '钉钉更新了计算结果，请重新核对加班时长。';
      return { key, rule, quote };
    }
    quote.preview.confirmed = true;
    quote.preview.compensation = quote.preview.manualCompensation ? confirmation.compensation : undefined;
    view.overtimePreview = quote.preview;
    const wire = packOvertime(field.name, suite, range, quote, { id: owner.userId, name: view.applicant });
    return { key, rule, quote, wire };
  }

  // 仅使用员工列表的顶层行，不能将摘要内嵌的其他单号作为可见审批。
  async function employeePage(owner: Account, source: typeof employeeApprovalSources[number], query: string, code?: string) {
    const response = await client.list(source, query, 1, undefined, {
      profile: owner.profile, ...(code ? { processCode: code, originatorId: owner.userId } : {}),
    });
    const values = object(response.result)?.values;
    if (response.success === false || response.ok === false || !Array.isArray(values)) throw new Error('钉钉未返回可核对的审批列表。');
    return values.slice(0, 20).flatMap((item): ApplicationCandidate[] => {
      const row = object(item);
      if (!row || typeof row.processInstanceId !== 'string' || !validIdentity.test(row.processInstanceId)) return [];
      if (code && ((row.originatorId ?? row.originatorUserId ?? row.originatorUserid) !== owner.userId ||
        (row.processCode !== undefined && row.processCode !== code) || (row.corpId !== undefined && row.corpId !== owner.corpId))) return [];
      const title = [row.title ?? row.processInstanceTitle, row.originatorName].filter((value) => typeof value === 'string').join(' · ');
      const timestamp = String(row.processCreateTime ?? row.createTime ?? '');
      return [{ id: row.processInstanceId, title: title || '审批单', createdAt: /^\d{13}$/.test(timestamp) ? Number(timestamp) : undefined }];
    });
  }

  async function reconcile(owner: Account, view: ApplicationDraft, attemptedAt: number) {
    try {
      if ((await account()).profile !== owner.profile) return;
      const rows = await employeePage(owner, 'list-submitted', '', view.template.code);
      if ((await account()).profile !== owner.profile) return;
      const end = Date.now() + 60_000;
      return rows.filter(({ createdAt }) => createdAt && createdAt >= attemptedAt - 60_000 && createdAt <= end);
    } catch { return; }
  }

  async function nativeCandidates(owner: Account, entry: DraftEntry) {
    const since = entry.externalAt;
    if (!since) throw new Error('请先打开钉钉原表单。');
    const rows = await employeePage(owner, 'list-submitted', '', entry.view.template.code);
    const end = Date.now() + 60_000;
    return rows.filter(({ createdAt }) => createdAt !== undefined && createdAt >= since && createdAt <= end);
  }

  return {
    async checkNative(ref: string, revision: unknown, selected?: string) {
      const owner = await account();
      const entry = draftFor(ref, owner);
      draftChange(entry, revision, ['external']);
      const check = (current: Account) => {
        if (draftFor(ref, current) !== entry) throw new Error('申请已变化，请重新打开。');
        draftChange(entry, revision, ['external']);
      };
      const matches = async (id: string) => {
        const payload = await client.instance(owner.profile, id);
        const detail = object(payload.result);
        return payload.success !== false && payload.ok !== false && detail?.processInstanceId === id &&
          detail.processCode === entry.view.template.code && (detail.originatorUserid ?? detail.originatorUserId) === owner.userId &&
          (detail.corpId === undefined || detail.corpId === owner.corpId);
      };
      const recent = await nativeCandidates(owner, entry);
      check(await account());
      if (selected === undefined) {
        // 员工列表通常不带模板编码，展示候选前从本人可见的详情核实。
        const candidates: ApplicationCandidate[] = [];
        for (const row of recent) {
          if (await matches(row.id)) candidates.push(row);
          check(await account());
        }
        entry.view = { ...entry.view, candidates, message: candidates.length
          ? '找到打开表单后本人发起的同模板申请。请逐一打开原单核对，再选择对应单据。'
          : '暂未查到对应申请。钉钉记录可能有延迟，请稍后再查，避免重复提交。' };
        return entry.view;
      }
      const item = recent.find(({ id }) => id === selected);
      if (!item || !entry.view.candidates?.some(({ id }) => id === selected)) throw new Error('请重新查询并核对原单。');
      if (!await matches(item.id)) throw new Error('原单的模板、组织或发起人无法核实，未关联。');
      check(await account());
      const instance = { id: item.id, ref: 'dingtalk-oa://instances/' + item.id, title: item.title };
      entry.view = { ...entry.view, phase: 'linked', revision: entry.view.revision + 1, instance, candidates: undefined,
        message: '已关联你核对的钉钉原单。本地草稿已停用，审批状态以原单为准。' };
      await discardFiles(entry);
      created(instance);
      return entry.view;
    },
    async lookup(ref: string, type: string, query: string) {
      const owner = await account();
      const entry = draftFor(ref, owner);
      const { revision } = entry.view;
      draftChange(entry, revision, ['editing', 'ready']);
      if (!query || query.length > 80 || /[\u0000-\u001f]/.test(query)) throw new Error('请填写 1 至 80 个字的搜索内容。');
      const check = async () => {
        if (draftFor(ref, await account()) !== entry) throw new Error('请重新打开表单。');
        draftChange(entry, revision, ['editing', 'ready']);
      };
      if (type === 'related') {
        const pages = await Promise.allSettled(employeeApprovalSources.map((source) => employeePage(owner, source, query)));
        await check();
        const results = new Map<string, ApplicationChoice>();
        for (const page of pages) if (page.status === 'fulfilled') {
          for (const row of page.value) results.set(row.id, { value: row.id, label: row.title + ' · ' + row.id, createdAt: row.createdAt });
        }
        if (pages.every((page) => page.status === 'rejected')) throw new Error('无法读取当前账号的审批列表。');
        return { choices: [...results.values()].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0)),
          message: pages.some((page) => page.status === 'rejected') ? '部分列表查询失败，仅显示已查到的审批。' : '每个员工审批列表最多显示前 20 条。' };
      }
      if (type !== 'person') throw new Error('未知的查询类型。');
      const people = await organizationChoices(client, owner, query);
      await check();
      const choices = people.map((person) => {
        const department = person.departments.join('/') || '部门未提供';
        const suffix = person.id.slice(-6);
        const name = person.name.slice(0, 32);
        const base = (name + '【' + department.slice(0, 24) + ' · ' + suffix).replace(/[、,，]/g, '/');
        let value = base + '】';
        for (let i = 2; entry.choices.has(value) && JSON.stringify(entry.choices.get(value)) !== JSON.stringify(person); i++) {
          value = base + ' · ' + i + '】';
        }
        entry.choices.set(value, person);
        return { value, label: [person.name, department, person.organization, '员工号尾号 ' + suffix, value !== base + '】' ? value : ''].filter(Boolean).join(' · ') };
      });
      return { choices, message: '仅显示已核验的本组织员工，最多 16 人。' };
    },
    async list(query: string) {
      const normalized = normalizeTemplate(query);
      const owner = await account();
      const overtime = /^(?:法定节假日)?加班(?:申请)?$/.test(normalized);
      const attendanceType = overtime ? 'overtime' : /^(请假|请假申请)$/.test(normalized) ? 'leave'
        : /^(外出|公出)(申请)?$/.test(normalized) ? 'travel' : /^(补卡|补打卡)(申请)?$/.test(normalized) ? 'repair-check' : undefined;
      if (attendanceType) {
        const result = records(await client.attendanceForms(owner.profile, attendanceType));
        const visible = await readCatalog(owner);
        return { templates: result.flatMap((item) => {
          if (typeof item.formName !== 'string' || (normalized.startsWith('法定') && !item.formName.includes('法定节假日加班')) ||
            typeof item.processCode !== 'string' || !validCode.test(item.processCode) ||
            !visible.some(({ code, title }) => code === item.processCode && title === item.formName)) return [];
          return [{ code: item.processCode, title: item.formName, category: '考勤' }];
        }) };
      }
      const all = await readCatalog(owner);
      if (separateReimbursement.test(normalized)) return { templates: [], message: '公司报销走「用友OA协同」，用友报销表单尚未接入。' };
      const exact = all.filter((item) => normalizeTemplate(item.title) === normalized);
      return { templates: exact.length ? exact : all.filter((item) => normalizeTemplate(item.title + item.category).includes(normalized)) };
    },
    async form(code: string) { return formFor(await account(), code); },
    async nativeForm(ref: string, revision: unknown, raw?: unknown, department?: string) {
      const owner = await account();
      const entry = draftFor(ref, owner);
      draftChange(entry, revision, ['editing', 'ready']);
      const fileVersion = entry.fileVersion;
      const { code, title } = entry.view.template;
      const current = await formFor(owner, code, false);
      if (current.applicant !== entry.view.applicant || current.template.title !== title || JSON.stringify(current.fields) !== JSON.stringify(entry.view.fields)) {
        throw new Error('钉钉模板已变化，请重新选择。');
      }
      const dept = department ?? entry.view.department;
      if (dept) matchingDepartment(current.departments, dept);
      const values = raw === undefined ? entry.view.values : checkValues(current.fields, raw);
      fileSelections(current.fields.filter(isFileField), values, entry.files);
      const fields = nativeFields(current.fields);
      if (!fields.length) throw new Error('当前表单没有需要转到钉钉填写的控件。');
      // 固定使用钉钉 PC 审批页，链接仅含组织和模板标识。
      const url = new URL('https://aflow.dingtalk.com/dingtalk/pc/query/pchomepage.htm');
      url.searchParams.set('corpid', owner.corpId);
      url.hash = '/custom/?processCode=' + code + '&selectKey=';
      if (fields.some(({ suiteType }) => suiteType === 'open.com.dd.suite.icontract' || suiteType === 'open.com.dd.suite.seal')) {
        const templates = records((await client.contractForms(owner.profile)).result);
        if (!templates.some((item) => item.processCode === code && item.pcUrl === url.href)) {
          throw new Error('无法确认当前账号的合同或用印入口，请在钉钉核对权限。');
        }
      }
      if (fields.some(({ trip }) => trip)) {
        const templates = records(await client.attendanceForms(owner.profile, 'out'));
        if (!templates.some((item) => item.processCode === code && item.formName === title &&
          verifyTravelEntry(item.submitUrl, owner.corpId, code))) {
          throw new Error('当前账号的商旅模板已变化，请在钉钉核对。');
        }
      }
      if (draftFor(ref, await account()) !== entry) throw new Error('申请已变化，请重新打开。');
      draftChange(entry, revision, ['editing', 'ready']);
      if (fileVersion !== entry.fileVersion) throw new Error('文件选择已变化，请重新核对。');
      entry.intent = undefined;
      entry.externalAt = Date.now();
      const edited = raw !== undefined;
      entry.view = { ...entry.view, values, department: dept, phase: 'external', revision: entry.view.revision + 1,
        ...(edited ? { tripReview: undefined, review: undefined } : {}), candidates: undefined,
        message: '本地提交已暂停。请核对钉钉身份，在原表单填写并提交，再回到这里查找原单。' };
      return { url: url.href, paused: entry.view };
    },
    async resume(ref: string, revision: unknown) {
      const entry = draftFor(ref, await account());
      draftChange(entry, revision, ['external']);
      entry.externalAt = undefined;
      entry.view = { ...entry.view, phase: 'editing', candidates: undefined, tripReview: undefined, review: undefined,
        revision: entry.view.revision + 1, message: '请重新核对表单及审批路径。' };
      return entry.view;
    },
    async clearDrafts() {
      await Promise.all([...drafts].filter(([, entry]) => entry.view.phase !== 'submitting')
        .map(([ref, entry]) => discardDraft(ref, entry)));
    },
    async prepare(code: string, raw: unknown, department: string, people?: unknown,
      attachments?: { refs: unknown; read: (ref: string) => Promise<Uint8Array> }) {
      const specified = people === undefined ? undefined : object(people);
      if (people !== undefined && (!specified || Object.values(specified).some((names) =>
        !Array.isArray(names) || names.some((name) => typeof name !== 'string')))) {
        throw new Error('自选处理人须按节点名称填写为姓名数组。');
      }
      const requestedPeople = specified as Record<string, string[]> | undefined;
      const owner = await account();
      const form = await formFor(owner, code);
      const dept = department ? matchingDepartment(form.departments, department) : form.departments.find(({ id }) => id === form.department);
      const values = { ...fieldDefaults(form.fields, form.applicant, dept), ...checkValues(form.fields, raw) };
      cleanExpired();
      if (drafts.size >= 40) throw new Error('临时表单过多，请先关闭几份再试。');
      const ref = applicationPrefix + randomUUID();
      const view: ApplicationDraft = { ...form, ref, department: dept?.id ?? '', revision: 0, phase: 'editing', values,
        ...(requestedPeople ? { requestedPeople } : {}) };
      const entry: DraftEntry = { owner: owner.profile, view, expires: Date.now() + lifetime, choices: new Map(), files: new Map(), fileVersion: 0 };
      if (attachments) {
        if (!fileAccess) throw new Error('工作台暂未提供审批文件导入。');
        const fields = form.fields.filter(isFileField);
        const skipped: string[] = [];
        for (const { ref, name, field } of conversationFiles(attachments.refs)) {
          const target = fileDestination(fields, name, field);
          try {
            if (!target && (field || !compatibleFileFields(fields, name).length)) {
              throw new Error('请选择表单中的图片或附件栏。');
            }
            checkFileLimit(entry, target);
            const bytes = await attachments.read(ref).catch(() => {
              throw new Error('无法读取对话原文件。');
            });
            if (!target && !compatibleFileFields(fields, name, bytes.byteLength).length) {
              throw new Error('图片超过 10 MB，当前表单没有可用的附件栏。');
            }
            const file = await stageApplicationFile(fileAccess.tempDir, target?.input ?? 'attachment', name, bytes);
            addDraftFile(entry, target, file);
          } catch (error) {
            skipped.push(name + '（' + (error instanceof Error ? error.message : '读取失败') + '）');
          }
        }
        if (skipped.length) entry.view.message = '未带入以下文件，请在表单中补选或调整字段：' + skipped.join('、');
      }
      if (drafts.size >= 40) {
        await discardFiles(entry);
        throw new Error('临时表单过多，请先关闭几份再试。');
      }
      drafts.set(ref, entry);
      entry.expiryTimer = setTimeout(cleanExpired, Math.max(0, entry.expires - Date.now())).unref();
      return { ref, title: form.template.title, missing: form.fields.filter((field) => field.required && !Object.hasOwn(entry.view.values, field.name))
        .map(({ name }) => name), blocked: blockingFields(form.fields).map(({ name }) => name), departmentNeeded: !view.department,
        ...(entry.view.message ? { message: entry.view.message } : {}) };
    },
    async view(ref: string) { return draftFor(ref, await account()).view; },
    async addFile(ref: string, revision: unknown, fieldName: string, token: string, name: string) {
      if (!fileAccess) throw new Error('工作台暂未提供审批文件导入。');
      const entry = draftFor(ref, await account());
      draftChange(entry, revision, ['editing', 'ready']);
      const field = entry.view.fields.filter(isFileField).find(({ name }) => name === fieldName);
      if (!field) throw new Error('请选择当前审批模板的文件控件。');
      checkFileLimit(entry, field);
      const file = await stageApplicationFile(fileAccess.tempDir, field.input, name, fileAccess.resolveInput(token));
      try {
        if (draftFor(ref, await account()) !== entry) throw new Error('申请已切换，请重新打开。');
        draftChange(entry, revision, ['editing', 'ready']);
        checkFileLimit(entry, field);
        return addDraftFile(entry, field, file);
      } catch (error) {
        await discardApplicationFile(file);
        throw error;
      }
    },
    async removeFile(ref: string, revision: unknown, id: string) {
      const entry = draftFor(ref, await account());
      draftChange(entry, revision, ['editing', 'ready']);
      const file = entry.files.get(id);
      if (!file) return;
      entry.files.delete(id);
      const fileNames = { ...entry.view.fileNames };
      const fileTargets = { ...entry.view.fileTargets };
      delete fileNames[id];
      delete fileTargets[id];
      const values = { ...entry.view.values };
      if (file.field) values[file.field] = fileIds(values, file.field).filter((fileId) => fileId !== id);
      updateDraftFiles(entry, { fileNames, fileTargets, values, pendingFileIds: entry.view.pendingFileIds?.filter((fileId) => fileId !== id) });
      await discardApplicationFile(file);
    },
    async moveFile(ref: string, revision: unknown, id: string, fieldName: string) {
      const entry = draftFor(ref, await account());
      draftChange(entry, revision, ['editing', 'ready']);
      const file = entry.files.get(id);
      const fields = entry.view.fields.filter(isFileField);
      const target = fields.find(({ name }) => name === fieldName);
      if (!file || !target || !entry.view.fileTargets?.[id]?.includes(fieldName)) {
        throw new Error('请选择此草稿中与文件兼容的图片或附件栏。');
      }
      if (file.field === fieldName) return;
      checkFieldFileLimit(entry, target);
      const values = { ...entry.view.values };
      if (file.field) values[file.field] = fileIds(values, file.field).filter((fileId) => fileId !== id);
      values[fieldName] = [...fileIds(values, fieldName), id];
      if (fields.find(({ name }) => name === file.field)?.input !== target.input) delete file.receipt;
      file.field = fieldName;
      updateDraftFiles(entry, { values, pendingFileIds: entry.view.pendingFileIds?.filter((fileId) => fileId !== id) });
    },
    async preview(ref: string, revision: unknown, raw: unknown, department: string, people: unknown, selection?: unknown) {
      const owner = await account();
      const entry = draftFor(ref, owner);
      draftChange(entry, revision, ['editing', 'ready']);
      if (entry.view.pendingFileIds?.length) throw new Error('请先为待分配的文件选择上传栏，或移除文件。');
      const fileVersion = entry.fileVersion;
      const changed = change(entry.view, entry.view, raw, department);
      fileSelections(changed.fields.filter(isFileField), changed.values, entry.files);
      const fields = changed.fields.filter((field) => field.input === 'overtime');
      if (fields.length > 1) throw new Error('该模板包含多个加班套件，请在钉钉填写。');
      if (blockingFields(changed.fields).length) throw new Error('这份申请含需要在钉钉处理的必填字段。');
      const overtime = fields[0] && await previewOvertime(owner, changed, fields[0], entry.overtime, selection);
      const checked = !fields.length || overtime?.wire ? await verify(owner, changed, people, entry.files, overtime) : undefined;
      if (drafts.get(ref) !== entry) throw new Error('这份申请已取消。');
      if (fileVersion !== entry.fileVersion) throw new Error('文件选择已变化，请重新核对。');
      draftChange(entry, revision, ['editing', 'ready']);
      entry.view = { ...changed, review: checked?.review, leavePreview: checked?.leavePreview, attendanceReview: checked?.attendanceReview,
        tripReview: checked?.tripReview, phase: checked?.intent ? 'ready' : 'editing', message: checked?.message ?? changed.message };
      entry.intent = checked?.intent;
      entry.overtime = overtime;
      return entry.view;
    },
    async cancel(ref: string, revision: unknown) {
      const entry = draftFor(ref, await account());
      draftChange(entry, revision, ['editing', 'ready', 'external']);
      await discardDraft(ref, entry);
      return { cancelled: true };
    },
    async confirm(ref: string, revision: unknown) {
      const owner = await account();
      const entry = draftFor(ref, owner);
      draftChange(entry, revision, ['ready']);
      const intent = entry.intent!;
      entry.intent = undefined;
      entry.view = { ...entry.view, phase: 'submitting' };
      let attemptedAt: number | undefined;
      try {
        const checked = await verify(owner, entry.view, entry.view.review?.people, entry.files, entry.overtime);
        if (!checked.intent || checked.intent.stamp !== intent.stamp) throw new Error('表单或审批路径已变化，请返回重新核对。');
        if ((await account()).profile !== owner.profile) throw new Error('钉钉账号已切换，请重新发起。');
        let submission = checked.intent.request;
        let uploaded = false;
        for (const { field, selected } of fileSelections(entry.view.fields.filter(isFileField), entry.view.values, entry.files)) {
          for (const file of selected) {
            if (file.receipt !== undefined) continue;
            if (!fileAccess) throw new Error('工作台暂未提供审批文件上传。');
            try {
              file.receipt = await uploadApplicationFile(field.input, file,
                (path, name) => fileAccess.upload(owner.profile, field.input, path, name));
            } catch {
              throw new Error('无法确认「' + file.name + '」已上传到钉钉。请重新核对申请后再试。');
            }
            uploaded = true;
          }
        }
        if (uploaded) {
          const final = await verify(owner, entry.view, entry.view.review?.people, entry.files, entry.overtime);
          if (!final.intent || final.intent.stamp !== intent.stamp) {
            entry.intent = final.intent;
            entry.view = { ...entry.view, review: final.review, leavePreview: final.leavePreview,
              tripReview: final.tripReview, attendanceReview: final.attendanceReview,
              phase: final.intent ? 'ready' : 'editing', revision: entry.view.revision + 1,
              message: final.message ?? '上传文件后审批信息已变化，请重新核对并确认。' };
            cleanExpired();
            return entry.view;
          }
          submission = final.intent.request;
        }
        if (uploaded && (await account()).profile !== owner.profile) throw new Error('钉钉账号已切换，请重新发起。');
        attemptedAt = Date.now();
        const result = await client.create(owner.profile, submission);
        const id = typeof result.result === 'string' ? result.result : String(object(result.result)?.processInstanceId ?? '');
        if ((result.success !== true && result.ok !== true) || !validIdentity.test(id)) {
          throw new Error('钉钉提交回执无法核验，请先查看「我发起的」，避免重复提交。');
        }
        departmentChoices.set(owner.profile, entry.view.department);
        const instance = { id, ref: 'dingtalk-oa://instances/' + id, title: entry.view.template.title };
        created(instance);
        const detail = await client.instance(owner.profile, id).then((payload) => object(payload.result)).catch(() => undefined);
        const checkedInstance = detail?.processInstanceId === id && detail.processCode === intent.request.processCode;
        entry.view = { ...entry.view, phase: 'submitted', instance, message: checkedInstance
          ? '已提交并在钉钉查到原单。' : '钉钉已返回单号，详情暂未回查，请打开原单核对。' };
      } catch (error) {
        if (attemptedAt !== undefined) {
          const candidates = await reconcile(owner, entry.view, attemptedAt);
          const result = !candidates ? '暂时无法查询「我发起的」。' : candidates.length
            ? '找到时间接近的同模板申请，请打开原单核对。' : '「我发起的」暂未查到相符申请，请稍后核对。';
          entry.view = { ...entry.view, phase: 'uncertain', candidates, message: '提交结果未确认。' + result + '请勿重复提交。' };
        } else {
          entry.view = { ...entry.view, phase: 'editing', message: error instanceof Error ? error.message : '请重新核对。' };
        }
      }
      if (attemptedAt !== undefined) await discardFiles(entry);
      entry.view.revision++;
      cleanExpired();
      return entry.view;
    },
  };
}

export function activateApplications(scope: PluginScope, created: Parameters<typeof makeApplications>[1]) {
  const client = new ApplicationClient(join(scope.dataDir, 'dws'));
  return makeApplications(client, created, {
    tempDir: scope.tempDir,
    resolveInput: (token) => scope.files.resolveInput(token),
    upload: (profile, type, path, name) => client.upload(profile, type, path, name),
  });
}
