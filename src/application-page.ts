import { applicationImageAccept, applicationPrefix, blockingFields, compatibleFileFields, isFileField,
  type ApplicationDraft, type ApplicationField, type ApplicationFile, type ApplicationOption, type ApplicationTemplate,
  type ApplicationValue, type ApplicationValues } from './application-contract.js';
import { button, call, node, openResource } from './live-page.js';

function label(name: string, control: HTMLElement, required = false): HTMLLabelElement {
  const wrapper = node('label');
  wrapper.append(node('span', name + (required ? ' *' : '')), control);
  return wrapper;
}

function selectOptions(options: ApplicationOption[], current: string, placeholder: string) {
  const select = node('select');
  select.append(new Option(placeholder, ''));
  for (const option of options) select.append(new Option(option.name, option.id));
  select.value = current;
  return select;
}

function textControl(value: string, type: string) {
  const input = node('input');
  input.type = type;
  input.value = type === 'datetime-local' ? value.replace(' ', 'T') : value;
  if (type === 'number') input.step = 'any';
  return input;
}

type FieldControl = { element: HTMLElement; read: () => ApplicationValue | undefined };

function controlFor(field: ApplicationField, value?: ApplicationValue): FieldControl {
  const scalar = typeof value === 'string' ? value : '';
  const values = Array.isArray(value) && value.every((item) => typeof item === 'string') ? value : [];
  const wrap = (input: HTMLElement, read: FieldControl['read']) => ({
    element: label(field.name, input, field.required), read,
  });
  if (field.input === 'unavailable') {
    return { element: node('p', field.name + (field.required ? '（必填）' : '（选填）') + ' · ' + field.reason, 'muted'),
      read: () => undefined };
  }
  if (field.input === 'table') {
    const group = node('fieldset', undefined, 'draft-form');
    group.append(node('legend', field.name + (field.required ? ' *' : '')));
    const rows = node('div', undefined, 'draft-form');
    const controls = new Map<HTMLElement, (readonly [string, FieldControl])[]>();
    const add = (initial: ApplicationValues) => {
      const line = node('div', undefined, 'draft-form');
      const fields = field.children!.map((item) => [item.name, controlFor(item, initial[item.name])] as const);
      line.append(...fields.map(([, control]) => control.element),
        button('删除此行', async () => { controls.delete(line); line.remove(); }));
      controls.set(line, fields);
      rows.append(line);
    };
    for (const row of Array.isArray(value) ? value : []) if (typeof row !== 'string') add(row);
    group.append(rows, button('添加一行', async () => { add({}); }));
    return { element: group, read: () => [...controls.values()].map(collectValues) as Array<Record<string, string | string[]>> };
  }
  if (field.input === 'select') {
    const select = selectOptions(field.options!.map((option) => ({ id: option, name: option })), scalar, '请选择');
    return wrap(select, () => select.value);
  }
  if (field.input === 'multiple') {
    const group = node('fieldset');
    group.append(node('legend', field.name + (field.required ? ' *' : '')));
    const choices = field.options!.map((option) => {
      const check = node('input');
      check.type = 'checkbox';
      check.checked = values.includes(option);
      check.className = 'inline-check';
      const caption = node('label', undefined, 'application-choice');
      caption.append(check, node('span', option));
      group.append(caption);
      return { option, check };
    });
    return { element: group, read: () => choices.filter(({ check }) => check.checked).map(({ option }) => option) };
  }
  if (field.input === 'range' || field.input === 'address') {
    const group = node('fieldset');
    group.append(node('legend', field.name + (field.required ? ' *' : '')));
    const labels = field.input === 'range' ? ['起始', field.endLabel ?? '结束'] : ['省', '市', '区', ...(field.multiple ? ['详细地址'] : [])];
    const type = field.input === 'address' ? 'text' : field.format?.endsWith('HH:mm') ? 'datetime-local' : 'date';
    const controls = labels.map((name, index) => {
      const input = textControl(values[index] ?? '', type);
      group.append(label(name, input));
      return input;
    });
    return { element: group, read: () => controls.some((input) => input.value) ? controls.map((input) => input.value) : undefined };
  }
  if (field.input === 'textarea') {
    const area = node('textarea');
    area.value = scalar;
    area.rows = 3;
    return wrap(area, () => area.value);
  }
  const type = field.input === 'datetime' ? 'datetime-local' : ['date', 'number'].includes(field.input) ? field.input : 'text';
  const input = textControl(scalar || values.join('、'), type);
  if (field.input === 'related') input.placeholder = '钉钉审批实例 ID';
  if (field.input === 'person' || (field.input === 'department' && field.multiple)) {
    input.placeholder = field.input === 'person' ? '钉钉通讯录中的姓名' : '部门名称';
    if (field.multiple) input.placeholder += '，多人或多部门用顿号隔开';
    return wrap(input, () => split(input.value));
  }
  return wrap(input, () => input.value);
}

function collectValues(controls: (readonly [string, FieldControl])[]): ApplicationValues {
  return Object.fromEntries(controls.flatMap(([name, control]) => {
    const value = control.read();
    return value === undefined ? [] : [[name, value]];
  }));
}

function split(value: string): string[] {
  return value.split(/[、,，]/).map((text) => text.trim()).filter(Boolean);
}

function formatValue(value: ApplicationValue): string {
  if (typeof value === 'string') return value;
  return value.map((item) => typeof item === 'string' ? item
    : Object.entries(item).map(([name, cell]) => name + ' ' + formatValue(cell)).join('，')).join('；');
}

function editFiles(draft: ApplicationDraft) {
  const { revision } = draft;
  const files = new Map(draft.files.map((file) => [file.id, { ...file }]));
  const fields = draft.fields.filter(isFileField);
  const containers = new Map(fields.map((field) => [field.name, node('div')]));
  const pending = node('fieldset');
  const unassigned = node('div');
  pending.append(node('legend', '待选择上传栏的文件'), unassigned);
  let importing = 0;

  function refresh() {
    for (const container of [...containers.values(), unassigned]) container.replaceChildren();
    for (const file of files.values()) {
      const row = node('div', undefined, 'actions');
      const choices = compatibleFileFields(fields, file.image);
      row.append(node('span', file.name));
      if (choices.length > 1 || (!file.field && choices.length)) {
        const select = selectOptions(choices.map(({ name }) => ({ id: name, name })), file.field, '选择上传栏');
        select.setAttribute('aria-label', '为「' + file.name + '」选择上传栏');
        select.onchange = () => { file.field = select.value; refresh(); };
        row.append(select);
      } else if (!choices.length) {
        row.append(node('span', '当前模板没有可用的上传栏', 'muted'));
      }
      const remove = button('移除', async () => {
        await call('removeApplicationFile', { revision, id: file.id });
        files.delete(file.id);
        refresh();
      });
      remove.setAttribute('aria-label', '移除「' + file.name + '」');
      row.append(remove);
      (containers.get(file.field) ?? unassigned).append(row);
    }
    pending.hidden = !unassigned.childElementCount;
  }

  const controls = fields.map((field) => {
    const group = node('fieldset', undefined, 'draft-form');
    const input = node('input');
    input.type = 'file';
    input.multiple = true;
    if (field.input === 'image') input.accept = applicationImageAccept;
    const error = node('p', '', 'muted');
    error.hidden = true;
    error.setAttribute('role', 'status');
    input.onchange = async () => {
      const selected = Array.from(input.files ?? []);
      input.disabled = true;
      error.hidden = true;
      importing++;
      try {
        for (const file of selected) {
          const imported = await window.workStudio.fileToken(file);
          const added = await call<ApplicationFile>('addApplicationFile', {
            revision, field: field.name, token: imported.token, name: imported.name,
          });
          files.set(added.id, added);
          refresh();
        }
      } catch (failure) {
        error.textContent = failure instanceof Error ? failure.message : '无法添加选中的文件。';
        error.hidden = false;
      } finally {
        importing--;
        input.value = '';
        input.disabled = false;
      }
    };
    group.append(node('legend', field.name + (field.required ? ' *' : '')), containers.get(field.name)!,
      label(field.input === 'image' ? '选择图片' : '选择附件', input), error);
    return group;
  });
  refresh();
  return { elements: [...controls, pending], selection() {
    if (importing) throw new Error('正在添加文件，请稍候再预览。');
    return [...files.values()].map(({ id, field }) => ({ id, field }));
  } };
}

export async function showApplicationCatalog(view: 'pending' | 'submitted' | 'copied' | 'document', mount: HTMLElement) {
  if (view !== 'submitted') return;
  const actions = node('div', undefined, 'actions');
  mount.append(actions);
  actions.append(button('发起申请', async () => {
    const { templates } = await call<{ templates: ApplicationTemplate[] }>('listApplicationForms');
    if (!templates.length) throw new Error('钉钉没有返回可用的申请模板。');
    const dialog = node('dialog');
    const names = templates.map(({ code, title, category }) => ({
      id: code, name: templates.filter((item) => item.title === title).length > 1 ? [title, category, code].filter(Boolean).join(' · ') : title,
    }));
    const select = selectOptions(names, '', '请选择模板');
    const search = textControl('', 'search');
    search.placeholder = '搜索模板';
    search.setAttribute('aria-label', '搜索申请模板');
    search.oninput = () => {
      const term = search.value.trim().toLocaleLowerCase();
      const pool = new Set(templates.filter((item) => (item.title + item.category).toLocaleLowerCase().includes(term)).map(({ code }) => code));
      select.replaceChildren(new Option('请选择模板', ''), ...names.filter(({ id }) => pool.has(id)).map((item) => new Option(item.name, item.id)));
    };
    const controls = node('div', undefined, 'actions');
    const dismiss = button('取消', async () => { dialog.close(); });
    const open = button('打开表单', async () => {
      if (!select.value) { select.focus(); return; }
      const draft = await call<Pick<ApplicationDraft, 'ref'> & { title: string }>('prepareApplication', { processCode: select.value, values: '{}' });
      await openResource(draft);
      dialog.close();
    }, 'primary');
    controls.append(dismiss, open);
    dialog.append(node('h2', '发起钉钉申请'), search, label('审批模板', select), controls);
    dialog.addEventListener('close', () => dialog.remove(), { once: true });
    mount.append(dialog);
    dialog.showModal();
  }, 'primary'));
}

export async function showApplication(ref: string, target: HTMLElement): Promise<boolean> {
  if (!ref.startsWith(applicationPrefix)) return false;
  const render = (draft: ApplicationDraft, editing = draft.phase !== 'ready') => {
    const { template, revision } = draft;
    target.replaceChildren(node('h1', template.title), node('p', '发起人 · ' + draft.applicant, 'muted'));
    if (draft.message) target.append(node('p', draft.message, 'receipt'));
    if (draft.phase === 'submitted' || draft.phase === 'uncertain' || draft.phase === 'submitting') {
      if (draft.instance) target.append(node('p', '钉钉单号 · ' + draft.instance.id),
        button('打开钉钉原单', () => openResource(draft.instance!)));
      return;
    }
    const footer = node('div', undefined, 'actions');
    const cancel = button('取消申请', async () => {
      await call('cancelApplication', { revision });
      target.replaceChildren(node('h1', '已取消'), node('p', '临时表单已丢弃。', 'muted'));
    });
    footer.append(cancel);
    if (draft.phase === 'ready' && !editing) {
      target.append(node('h2', '核对后提交'), node('p', '发起部门 · ' + draft.departments.find(({ id }) => id === draft.department)?.name));
      const checklist = node('dl');
      for (const [name, value] of Object.entries(draft.values)) {
        const row = node('div');
        row.append(node('dt', name), node('dd', formatValue(value)));
        checklist.append(row);
      }
      for (const field of draft.fields.filter(isFileField)) {
        const names = draft.files.filter((file) => file.field === field.name).map(({ name }) => name);
        if (names.length) {
          const row = node('div');
          row.append(node('dt', field.name + (field.input === 'image' ? '（图片）' : '（附件）')),
            node('dd', names.join('、')));
          checklist.append(row);
        }
      }
      target.append(checklist);
      if (draft.review) appendRoute(target, draft);
      const optional = draft.fields.filter((field) => field.input === 'unavailable' && !field.required);
      if (optional.length) target.append(node('p', '未随单提交的选填字段 · ' + optional.map(({ name }) => name).join('、'), 'muted'));
      const back = button('返回修改', async () => { render(draft, true); });
      const submit = button('确认提交到钉钉', async () => {
        cancel.disabled = back.disabled = true;
        try { render(await call<ApplicationDraft>('confirmApplication', { revision })); }
        finally { cancel.disabled = back.disabled = false; }
      }, 'primary');
      footer.append(back, submit);
      target.append(footer);
      return;
    }
    const form = node('div', undefined, 'draft-form');
    const department = selectOptions(draft.departments, draft.department, '选择所属部门');
    const uploads = editFiles(draft);
    const fields = draft.fields.filter((field) => !isFileField(field)).map((field) => [field.name, controlFor(field, draft.values[field.name])] as const);
    form.append(label('发起部门', department, true), ...fields.map(([, field]) => field.element), ...uploads.elements);
    target.append(form);
    const blocked = blockingFields(draft.fields);
    if (blocked.length) target.append(node('p', '请在钉钉完成这些必填字段 · ' + blocked.map(({ name }) => name).join('、'), 'receipt'));
    const route = draft.review ? appendRoute(target, draft, editing) : [];
    if (!blocked.length) {
      footer.append(button('核对并预览', async () => {
        const people = Object.fromEntries(route.map(({ key, input }) => [key, split(input.value)]));
        render(await call<ApplicationDraft>('previewApplication', {
          revision, values: JSON.stringify(collectValues(fields)), department: department.value,
          people: JSON.stringify(people), attachments: JSON.stringify(uploads.selection()),
        }));
      }, 'primary'));
    }
    target.append(footer);
  };
  render(await call<ApplicationDraft>('applicationDraft'));
  return true;
}

function appendRoute(target: HTMLElement, draft: ApplicationDraft, edit = false) {
  const review = draft.review!;
  const section = node('section');
  section.append(node('h2', '审批路径'));
  const lines = node('ul');
  lines.append(...review.lines.map((line) => node('li', line)));
  section.append(lines);
  const controls = review.nodes.flatMap(({ key, name, required }) => {
    const value = (review.people[key] ?? []).join('、');
    if (!edit) {
      if (value) section.append(node('p', name + ' · ' + value));
      return [];
    }
    const input = textControl(value, 'text');
    input.placeholder = '填写钉钉姓名，多人用顿号隔开';
    section.append(label(name, input, required));
    return [{ key, input }];
  });
  target.append(section);
  return controls;
}
