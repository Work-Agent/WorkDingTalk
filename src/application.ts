import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeTemplate } from './batch.js';
import { DingTalkReader, object } from './dws.js';
import { resolveOrganizationPerson } from './dingtalk-people.js';
import { records } from './live-data.js';
import { applicationPrefix, blockingFields, isFileField, type ApplicationDraft, type ApplicationField, type ApplicationFileType, type ApplicationForm, type ApplicationOption,
  type ApplicationRouteNode, type ApplicationTemplate, type ApplicationValue, type ApplicationValues } from './application-contract.js';
import { checkValues, fieldDefaults, formFields, required } from './application-fields.js';
import { chatFiles, confirmedFile, fileExtension, fileReceipt, registerFile, requireFiles, selectFiles,
  type DraftFile, type FileSource } from './application-files.js';

type Account = { profile: string; corpId: string; corpName: string; userId: string };
type Employee = { name: string; departments: ApplicationOption[]; defaultDepartment: string };
type WireValue = { name: string; value: string };
type Submission = { processCode: string; deptId: number; formComponentValues: WireValue[];
  targetSelectActioners?: Array<{ actionerKey: string; actionerStaffIds: string[] }> };
type DraftEntry = { owner: string; expires: number; view: ApplicationDraft; files: Map<string, DraftFile>;
  intent?: { request: Submission; stamp: string; routeStamp: string } };
type ReadFileRef = (ref: string) => Promise<Uint8Array>;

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
  searchPerson(profile: string, name: string) {
    return this.json(['aisearch', 'person', '--query', name, '--dimension', 'name', '--profile', profile]);
  }
  person(profile: string, id: string) {
    return this.json(['contact', 'user', 'get', '--ids', id, '--profile', profile]);
  }
  instance(profile: string, id: string) {
    return this.json(['oa', 'approval', 'detail', '--instance-id', id, '--profile', profile]);
  }
  forecast(profile: string, { processCode, deptId, formComponentValues }: Submission) {
    return this.json(['oa', 'approval', 'forecast-process', '--profile', profile, '--request',
      JSON.stringify({ processCode, deptId, formComponentValues: [formComponentValues] })]);
  }
  async upload(profile: string, type: ApplicationFileType, name: string, bytes: Uint8Array) {
    const folder = await mkdtemp(join(tmpdir(), 'workstudio-dingtalk-'));
    try {
      const file = join(folder, 'upload' + fileExtension(name));
      await writeFile(file, bytes, { mode: 0o600 });
      const reply = await this.json(['oa', 'approval', type, 'upload', '--file', file,
        ...(type === 'attachment' ? ['--file-name', name] : []), '--profile', profile, '--yes'], true);
      return fileReceipt(reply, type, name);
    } finally {
      await rm(folder, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  create(profile: string, request: Submission) {
    return this.json(['oa', 'approval', 'create-instance', '--yes', '--profile', profile,
      '--request', JSON.stringify(request)], true);
  }
}

type Client = Pick<ApplicationClient, 'account' | 'forms' | 'schema' | 'self' | 'searchPerson' | 'person' | 'forecast' | 'create' | 'instance' | 'upload'>;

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

function routeFrom(response: unknown) {
  const result = records(response).find((row) => row.forecastSuccess === true && Array.isArray(row.workflowActivityRuleVOs));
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
      if (!key || nodes.some((node) => node.key === key)) throw new Error('钉钉返回的自选节点无法核验。');
      const node: ApplicationRouteNode = { key, name: name || '自选节点',
        required: actor?.required !== false && actor?.required !== 'false' };
      if (actor?.actorType === 'approver') node.role = '审批人';
      if (actor?.actorType === 'notifier') node.role = '抄送人';
      nodes.push(node);
      stamps.push([row?.activityId, type, node]);
      continue;
    }
    if (/approv|notif/i.test(type) && (!people.length || people.some(([id]) => !id))) {
      throw new Error('钉钉未能确认审批或抄送节点的处理人。');
    }
    if (name) lines.push(name + (people.length ? ' · ' + people.map(([, label]) => label).join('、') : ''));
    stamps.push([row?.activityId, name, type, people]);
  }
  if (!lines.length && !nodes.length) throw new Error('钉钉未返回可核对的流程节点。');
  return { lines, nodes, stamps };
}

export function makeApplications(client: Client, created: (item: NonNullable<ApplicationDraft['instance']>) => void) {
  const drafts = new Map<string, DraftEntry>();
  let catalog: { owner: string; until: number; templates: Promise<ApplicationTemplate[]> } | undefined;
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

  function getCatalog(owner: Account) {
    if (catalog?.owner === owner.profile && catalog.until > Date.now()) return catalog.templates;
    const templates = readCatalog(owner).catch((error) => {
      if (catalog?.templates === templates) catalog = undefined;
      throw error;
    });
    catalog = { owner: owner.profile, until: Date.now() + 60_000, templates };
    return templates;
  }

  async function formFor(owner: Account, code: string): Promise<ApplicationForm> {
    if (!validCode.test(code)) throw new Error('请从钉钉返回的可用模板中选择。');
    const template = (await getCatalog(owner)).find((item) => item.code === code);
    if (!template) throw new Error('该模板不在当前账号的钉钉发起列表。公司报销请走「用友OA协同」。');
    const [employeeResponse, schemaResponse] = await Promise.all([
      client.self(owner.profile), client.schema(owner.profile, code),
    ]);
    const employee = getEmployee(employeeResponse, owner);
    const schema = object(schemaResponse.result);
    if (!schema || (schema.processCode !== undefined && schema.processCode !== code)
      || separateReimbursement.test(String(schema.processName ?? ''))) throw new Error('无法核对钉钉模板。');
    const previous = departmentChoices.get(owner.profile);
    return { template, applicant: employee.name, departments: employee.departments,
      department: employee.departments.some((item) => item.id === previous) ? previous! : employee.defaultDepartment,
      fields: formFields(schema.content) };
  }

  function discardFiles(entry: DraftEntry) {
    for (const file of entry.files.values()) void file.dispose?.().catch(() => undefined);
    entry.files.clear();
  }

  function cleanExpired() {
    for (const [ref, entry] of drafts) {
      if (entry.expires <= Date.now() && entry.view.phase !== 'submitting') {
        discardFiles(entry);
        drafts.delete(ref);
      }
    }
  }

  function draftFor(ref: string, owner?: Account): DraftEntry {
    cleanExpired();
    const entry = drafts.get(ref);
    if (!entry || (owner && entry.owner !== owner.profile)) throw new Error('申请已取消、过期，或钉钉账号已切换。');
    return entry;
  }

  function draftChange(entry: DraftEntry, revision: unknown, phases: ApplicationDraft['phase'][]) {
    if (!phases.includes(entry.view.phase) || entry.view.revision !== revision) {
      throw new Error('申请状态已更新，请重新打开表单。');
    }
  }

  async function resolvePerson(owner: Account, applicant: string, name: string): Promise<string> {
    if (name === applicant || name === '本人' || name === '我') return owner.userId;
    return resolveOrganizationPerson(client, owner, name);
  }

  async function wireValues(owner: Account, form: ApplicationForm, fields: ApplicationField[], values: ApplicationValues): Promise<WireValue[]> {
    const wire = async (field: ApplicationField, value: ApplicationValue): Promise<string> => {
      if (field.input === 'person') return JSON.stringify(await Promise.all((value as string[])
        .map((name) => resolvePerson(owner, form.applicant, name))));
      if (field.input === 'department') {
        const resolve = (name: string) => matchingDepartment(form.departments, name).id;
        return Array.isArray(value) ? JSON.stringify((value as string[]).map(resolve)) : resolve(value);
      }
      if (field.input === 'table') return JSON.stringify(await Promise.all((value as Array<Record<string, string | string[]>>)
        .map((row) => wireValues(owner, form, field.children!, row))));
      if (field.input === 'related') {
        const detail = object((await client.instance(owner.profile, value as string)).result);
        if (detail?.processInstanceId !== value) throw new Error('无法核验关联审批单「' + value + '」。');
      }
      return typeof value === 'string' ? value : JSON.stringify(value);
    };
    return Promise.all(fields.filter(({ name }) => Object.hasOwn(values, name))
      .map(async (field) => ({ name: field.name, value: await wire(field, values[field.name]!) })));
  }

  function fillIdentity(value: string, applicant: string) {
    return value === '我' || value === '本人' ? applicant : value;
  }

  function uploadedValues(view: ApplicationDraft, files: Map<string, DraftFile>): WireValue[] {
    return view.fields.filter(isFileField).flatMap((field) => {
      const selected = view.files.filter((file) => file.field === field.name);
      const receipts = selected.map(({ id }) => files.get(id)?.uploads?.[field.input]);
      return receipts.length && receipts.every((value) => value !== undefined)
        ? [{ name: field.name, value: JSON.stringify(receipts) }] : [];
    });
  }

  async function uploadFiles(owner: Account, entry: DraftEntry) {
    for (const { id, name, field } of entry.view.files) {
      const source = entry.files.get(id)!;
      const type = entry.view.fields.filter(isFileField).find((item) => item.name === field)!.input;
      const bytes = await confirmedFile(source, type);
      if (source.uploads?.[type] !== undefined) continue;
      try {
        const receipt = await client.upload(owner.profile, type, name, bytes);
        (source.uploads ??= {})[type] = receipt;
      } catch {
        throw new Error('无法确认「' + name + '」已上传到钉钉。请重新核对申请后再试。');
      }
    }
  }

  async function verify(owner: Account, view: ApplicationDraft, selectedPeople: unknown, uploaded: WireValue[]) {
    const current = await formFor(owner, view.template.code);
    if (current.applicant !== view.applicant || current.template.title !== view.template.title
      || JSON.stringify(current.fields) !== JSON.stringify(view.fields)) throw new Error('钉钉模板或账号资料已更新，请重新填写。');
    if (blockingFields(current.fields).length) throw new Error('这份申请含需要在钉钉处理的必填字段。');
    const dept = matchingDepartment(current.departments, view.department);
    const values = checkValues(current.fields, view.values, true);
    requireFiles(current.fields, view.files);
    const formComponentValues = [...await wireValues(owner, current, current.fields, values), ...uploaded];
    const request: Submission = { processCode: current.template.code, deptId: Number(dept.id), formComponentValues };
    const route = routeFrom(await client.forecast(owner.profile, request));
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
      return [node.key, [...new Set(entry.map((cell: string) => fillIdentity(cell.trim(), current.applicant)))]];
    }));
    const missing = route.nodes.some((node) => node.required && !people[node.key]?.length);
    const review = { lines: route.lines, nodes: route.nodes, people };
    if (missing) return { review };
    if (route.nodes.length) {
      try {
        request.targetSelectActioners = (await Promise.all(route.nodes.map(async ({ key }) => ({
          actionerKey: key, actionerStaffIds: await Promise.all(people[key]!.map((name) => resolvePerson(owner, current.applicant, name))),
        })))).filter(({ actionerStaffIds }) => actionerStaffIds.length);
      } catch (error) {
        return { review, message: error instanceof Error ? error.message : '无法核验自选处理人。' };
      }
    }
    const routeStamp = JSON.stringify([dept.name, route.stamps, review.people, request.targetSelectActioners]);
    return { review, intent: { request, routeStamp, stamp: JSON.stringify([request, routeStamp, view.files]) } };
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

  return {
    async list(query: string) {
      const normalized = normalizeTemplate(query);
      const all = await getCatalog(await account());
      if (separateReimbursement.test(normalized)) return { templates: [], message: '公司报销走「用友OA协同」，用友报销表单尚未接入。' };
      const exact = all.filter((item) => normalizeTemplate(item.title) === normalized);
      return { templates: exact.length ? exact : all.filter((item) => normalizeTemplate(item.title + item.category).includes(normalized)) };
    },
    async form(code: string) { return formFor(await account(), code); },
    async prepare(code: string, raw: unknown, department: string, people?: unknown, attachments?: unknown, readRef?: ReadFileRef) {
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
      const draftFiles: DraftFile[] = [];
      for (const file of chatFiles(attachments)) {
        if (!readRef) throw new Error('当前会话无法读取文件引用。');
        draftFiles.push(await registerFile(form.fields, { read: () => readRef(file.ref) }, file.name, file.field));
      }
      const ref = applicationPrefix + randomUUID();
      const files = draftFiles.map(({ info }) => info);
      const view: ApplicationDraft = { ...form, ref, department: dept?.id ?? '', revision: 0, phase: 'editing', values, files,
        ...(requestedPeople ? { requestedPeople } : {}) };
      drafts.set(ref, { owner: owner.profile, view, expires: Date.now() + lifetime,
        files: new Map(draftFiles.map((file) => [file.info.id, file])) });
      const missing = form.fields.filter((field) => field.required && (isFileField(field)
        ? !files.some((file) => file.field === field.name) : !Object.hasOwn(values, field.name))).map(({ name }) => name);
      return { ref, title: form.template.title, missing, blocked: blockingFields(form.fields).map(({ name }) => name), departmentNeeded: !view.department };
    },
    async view(ref: string) { return draftFor(ref, await account()).view; },
    async addFile(ref: string, revision: unknown, field: string, name: string, source: FileSource) {
      try {
        const entry = draftFor(ref, await account());
        draftChange(entry, revision, ['editing', 'ready']);
        if (entry.files.size >= 40) throw new Error('待核对的文件过多，请先预览已有选择。');
        const file = await registerFile(entry.view.fields, source, name, field);
        if (drafts.get(ref) !== entry) throw new Error('这份申请已取消。');
        draftChange(entry, revision, ['editing', 'ready']);
        if (entry.files.size >= 40) throw new Error('待核对的文件过多，请先预览已有选择。');
        entry.files.set(file.info.id, file);
        return file.info;
      } catch (error) {
        await source.dispose?.().catch(() => undefined);
        throw error;
      }
    },
    async removeFile(ref: string, revision: unknown, id: string) {
      const entry = draftFor(ref, await account());
      draftChange(entry, revision, ['editing', 'ready']);
      // Only discard uncommitted imports here. Files in the previous preview stay
      // valid until the form is previewed again with the updated selection.
      if (entry.view.files.some((file) => file.id === id)) return;
      const file = entry.files.get(id);
      entry.files.delete(id);
      await file?.dispose?.().catch(() => undefined);
    },
    async preview(ref: string, revision: unknown, raw: unknown, department: string, people: unknown, attachments?: unknown) {
      const owner = await account();
      const entry = draftFor(ref, owner);
      draftChange(entry, revision, ['editing', 'ready']);
      const changed = change(entry.view, entry.view, raw, department);
      changed.files = selectFiles(changed.fields, entry.files, attachments ?? changed.files);
      const checked = await verify(owner, changed, people, uploadedValues(changed, entry.files));
      if (drafts.get(ref) !== entry) throw new Error('这份申请已取消。');
      draftChange(entry, revision, ['editing', 'ready']);
      entry.view = { ...changed, review: checked.review, phase: checked.intent ? 'ready' : 'editing', message: checked.message };
      entry.intent = checked.intent;
      for (const [id, file] of entry.files) {
        if (changed.files.some((item) => item.id === id)) continue;
        entry.files.delete(id);
        void file.dispose?.().catch(() => undefined);
      }
      return entry.view;
    },
    async cancel(ref: string, revision: unknown) {
      const entry = draftFor(ref);
      draftChange(entry, revision, ['editing', 'ready']);
      discardFiles(entry);
      drafts.delete(ref);
      return { cancelled: true };
    },
    async confirm(ref: string, revision: unknown) {
      const owner = await account();
      const entry = draftFor(ref, owner);
      draftChange(entry, revision, ['ready']);
      const intent = entry.intent!;
      entry.intent = undefined;
      entry.view = { ...entry.view, phase: 'submitting' };
      let attempted = false;
      try {
        const previousUploads = uploadedValues(entry.view, entry.files);
        const checked = await verify(owner, entry.view, entry.view.review?.people, previousUploads);
        if (!checked.intent || checked.intent.stamp !== intent.stamp) throw new Error('表单或审批路径已变化，请返回重新核对。');
        await uploadFiles(owner, entry);
        const uploads = uploadedValues(entry.view, entry.files);
        const final = uploads.length === previousUploads.length ? checked
          : await verify(owner, entry.view, entry.view.review?.people, uploads);
        if (!final.intent || final.intent.routeStamp !== intent.routeStamp) {
          throw new Error('添加文件后审批路径发生变化，请重新预览并确认。');
        }
        attempted = true;
        const result = await client.create(owner.profile, final.intent.request);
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
        entry.view = { ...entry.view, phase: attempted ? 'uncertain' : 'editing',
          message: error instanceof Error ? error.message : '提交结果待核对。' };
      }
      if (attempted) discardFiles(entry);
      entry.view.revision++;
      return entry.view;
    },
  };
}

export function activateApplications(dataDir: string, created: Parameters<typeof makeApplications>[1]) {
  return makeApplications(new ApplicationClient(join(dataDir, 'dws')), created);
}
