import { applicationPrefix, attendanceUnit, blockingFields, maxTripLegs, type ApplicationDraft, type ApplicationField, type ApplicationOption, type ApplicationTemplate,
  type ApplicationValue, type ApplicationValues, type AttendanceReview, type AttendanceUnit, type GooutSuite, type LeaveOption, type OvertimePreview, type OvertimeUnit } from './application-contract.js';
import type { FileField } from './application-files.js';
import { tripTimingReminders } from './application-trip-reminders.js';
import { button, call, node, openResource } from './live-page.js';

function fieldTitle<K extends 'span' | 'legend'>(tag: K, name: string, required: boolean) {
  const title = node(tag, name);
  if (required) {
    const marker = node('span', ' *', 'application-required');
    marker.setAttribute('aria-hidden', 'true');
    title.append(marker);
  }
  return title;
}

function label(name: string, control: HTMLElement, required = false): HTMLLabelElement {
  const wrapper = node('label');
  wrapper.classList.add('application-field');
  wrapper.append(fieldTitle('span', name, required), control);
  if (control instanceof HTMLInputElement || control instanceof HTMLSelectElement || control instanceof HTMLTextAreaElement) {
    control.name = name;
    if (required) control.setAttribute('aria-required', 'true');
  }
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
let lastTripReminderId = 0;

function tripStartInput(row?: Element) {
  return row?.querySelector<HTMLInputElement>('.application-trip-start input[type="date"]');
}

function attendanceControls(labels: readonly string[], values: string[], unit: AttendanceUnit) {
  const group = node('div', undefined, 'application-time-group');
  const controls = labels.map((name, index) => {
    const [date, period] = (values[index] ?? '').replace('T', ' ').split(' ');
    const initial = unit === 'hour' ? (period?.includes(':') ? date + ' ' + period : '') : date ?? '';
    const input = textControl(initial, unit === 'hour' ? 'datetime-local' : 'date');
    const field = label(name, input, true);
    group.append(field);
    if (unit !== 'halfDay') return () => input.value;
    const half = selectOptions(['上午', '下午'].map((item) => ({ id: item, name: item })), period ?? '', '请选择');
    const row = node('div', undefined, 'application-date-line');
    field.replaceWith(row);
    const periodField = label('时段', half, true);
    half.name = name + '时段';
    half.setAttribute('aria-label', name + '时段');
    row.append(field, periodField);
    return () => input.value && half.value ? input.value + ' ' + half.value : '';
  });
  return { element: group, read: () => controls.map((read) => read()) };
}

function leaveControl(field: ApplicationField, values: string[], options: LeaveOption[]): FieldControl {
  const group = node('fieldset', undefined, 'draft-form');
  group.append(node('legend', '请假时间'));
  const choices = options.map(({ id, name, balance }) => ({
    id, name: balance ? name + '（剩余 ' + balance.amount + ' ' + balance.unit + '）' : name,
  }));
  const select = selectOptions(choices, values[0] ?? '', '请选择假种');
  const times = node('div');
  let timing: ReturnType<typeof attendanceControls> | undefined;
  const renderTimes = (initial: string[]) => {
    const active = options.find(({ id }) => id === select.value);
    timing = undefined;
    if (!active || active.unavailable) {
      times.replaceChildren(...(active?.unavailable ? [node('p', active.unavailable, 'receipt')] : []));
      return;
    }
    timing = attendanceControls(field.leave!.labels, initial, attendanceUnit(active.unit));
    times.replaceChildren(timing.element);
  };
  select.onchange = () => renderTimes([]);
  renderTimes(values.slice(1));
  group.append(label('假种', select, true), times);
  return { element: group, read: () => [select.value, ...(timing?.read() ?? ['', ''])] };
}

function gooutControl(suite: GooutSuite, values: string[]): FieldControl {
  const group = node('fieldset', undefined, 'draft-form');
  group.append(node('legend', '外出时间'));
  const choice = selectOptions(suite.options, values[0] ?? '', '请选择外出类型');
  if (suite.category) group.append(label(suite.category.name, choice, true));
  const times = node('div');
  function buildTimes(values: string[]) {
    const unit = suite.options.find(({id}) => id === choice.value)?.unit ?? suite.unit;
    const timing = attendanceControls([suite.from.name, suite.to.name], values, unit);
    times.replaceChildren(timing.element);
    return timing;
  }
  let timing = buildTimes(values.slice(1, 3));
  choice.onchange = () => { timing = buildTimes([]); };
  group.append(times);
  const travelers = textControl(values.slice(3).join('、'), 'text');
  if (suite.traveler) {
    travelers.placeholder = '填写钉钉姓名，多人用顿号隔开';
    group.append(label(suite.traveler.name, travelers, suite.travelerRequired));
  }
  return { element: group, read: () => [choice.value, ...timing.read(), ...split(travelers.value)] };
}

function fileName(name: string) {
  const item = node('span', undefined, 'application-file-name');
  const icon = node('span', undefined, 'application-file-icon');
  icon.setAttribute('aria-hidden', 'true');
  item.append(icon, node('span', name));
  return item;
}

function editApplicationFiles(draft: ApplicationDraft) {
  const files = new Map(Object.entries(draft.fileNames ?? {}).map(([id, name]) =>
    [id, { name, targets: draft.fileTargets?.[id] ?? [] }]));
  const controls = new Map<string, ReturnType<typeof fileControl>>();
  let editing = false;

  async function edit(notice: HTMLParagraphElement, fallback: string, action: () => Promise<void>) {
    if (editing) {
      notice.textContent = '请等当前文件调整完成。';
      return;
    }
    editing = true;
    notice.textContent = '';
    try {
      await action();
    } catch (error) {
      notice.textContent = error instanceof Error ? error.message : fallback;
    } finally {
      editing = false;
    }
  }

  function fileControl(field: FileField | undefined, ids: string[]) {
    const key = field?.name ?? '';
    const selected = new Set(ids.filter((id) => files.has(id)));
    const group = node('fieldset', undefined, 'application-file-field');
    const legend = fieldTitle('legend', field?.name ?? '待选择上传栏的文件', field?.required ?? false);
    if (field?.required) legend.setAttribute('aria-label', field.name + '（必填）');
    const box = node('div', undefined, 'application-file-box');
    const list = node('ul', undefined, 'application-file-list');
    const notice = node('p', undefined, 'application-file-notice');
    notice.setAttribute('role', 'status');
    const count = node('span', undefined, 'application-file-count');
    const input = field && node('input');

    function showFiles(focusId?: string) {
      group.hidden = !field && !selected.size;
      if (field) count.textContent = selected.size ? `已添加 ${selected.size} / ${field.fileLimit} 个` : `最多 ${field.fileLimit} 个`;
      list.hidden = !selected.size;
      let focus: HTMLElement | undefined;
      list.replaceChildren(...Array.from(selected, (id) => {
        const { name, targets } = files.get(id)!;
        const row = node('li');
        const actions = node('div', undefined, 'application-file-actions');
        const remove = button('移除', () => edit(notice, '移除失败，请重试。', async () => {
          await call('removeApplicationFile', { revision: draft.revision, id });
          selected.delete(id);
          files.delete(id);
          showFiles();
          (input ?? list.querySelector<HTMLElement>('select, button') ?? controls.values().next().value?.input)?.focus();
        }), 'application-file-remove');
        remove.setAttribute('aria-label', '移除 ' + name);
        let move: HTMLSelectElement | undefined;
        if (targets.some((target) => target !== key)) {
          move = selectOptions(targets.map((name) => ({ id: name, name })), key, '选择上传栏');
          move.className = 'application-file-target';
          move.options[0]!.disabled = true;
          move.setAttribute('aria-label', '为「' + name + '」选择上传栏');
          const select = move;
          select.onchange = () => {
            const destination = select.value;
            select.value = key;
            const target = controls.get(destination);
            if (destination === key || !target) return;
            void edit(notice, '换栏失败，请重试。', async () => {
              await call('moveApplicationFile', { revision: draft.revision, id, field: destination });
              selected.delete(id);
              target.selected.add(id);
              showFiles();
              target.showFiles(id);
            });
          };
          actions.append(move);
        }
        if (id === focusId) focus = move ?? remove;
        actions.append(remove);
        row.append(fileName(name), actions);
        return row;
      }));
      focus?.focus();
    }

    if (field && input) {
      const tools = node('div', undefined, 'application-file-tools');
      const choose = node('label', undefined, 'application-file-picker');
      input.type = 'file';
      input.multiple = true;
      if (field.input === 'image') input.accept = '.jpg,.jpeg,.png,.gif,.webp,.bmp';
      choose.append(input, node('span', field.input === 'image' ? '选择图片' : '选择附件'));
      tools.append(count, choose);
      box.append(tools);
      input.addEventListener('change', async () => {
        const incoming = Array.from(input.files ?? []);
        input.value = '';
        if (!incoming.length) return;
        if (selected.size + incoming.length > field.fileLimit!) {
          notice.textContent = '「' + field.name + '」最多可添加 ' + field.fileLimit + ' 个文件。';
          return;
        }
        const restoreFocus = document.activeElement === input;
        input.disabled = true;
        await edit(notice, '添加失败，请重试。', async () => {
          notice.textContent = '正在添加文件…';
          for (const file of incoming) {
            const { token, name } = await window.workStudio.fileToken(file);
            const saved = await call<{ id: string; name: string; targets: string[] }>('addApplicationFile', {
              revision: draft.revision, field: key, inputToken: token, name,
            });
            files.set(saved.id, saved);
            selected.add(saved.id);
            showFiles();
          }
          notice.textContent = '';
        });
        input.disabled = false;
        if (restoreFocus && document.activeElement === document.body) input.focus({ preventScroll: true });
      });
    }
    box.append(list, notice);
    group.append(legend, box);
    showFiles();
    return { element: group, input, selected, showFiles, read() {
      if (editing) throw new Error('请等文件调整完成后再核对。');
      return [...selected];
    } };
  }

  for (const field of draft.fields) {
    if (field.input !== 'image' && field.input !== 'attachment') continue;
    const value = draft.values[field.name];
    controls.set(field.name, fileControl(field as FileField, Array.isArray(value) ? value as string[] : []));
  }
  const pending = draft.pendingFileIds?.length ? fileControl(undefined, draft.pendingFileIds).element : undefined;
  return { controls, pending };
}

function controlFor(field: ApplicationField, value?: ApplicationValue, unit?: OvertimeUnit, leaveTypes: LeaveOption[] = [], attendance?: AttendanceReview): FieldControl {
  const scalar = typeof value === 'string' ? value : '';
  const values = Array.isArray(value) && value.every((item) => typeof item === 'string') ? value : [];
  const wrap = (input: HTMLElement, read: FieldControl['read']) => ({
    element: label(field.name, input, field.required), read,
  });
  if (field.input === 'unavailable') {
    return { element: node('p', field.name + (field.required ? '（必填）' : '（选填）') + ' · ' + field.reason, 'muted'),
      read: () => undefined };
  }
  if (field.input === 'leave') return leaveControl(field, values, leaveTypes);
  if (field.input === 'half-day') {
    const timing = attendanceControls([field.name], [scalar], 'halfDay');
    return { element: timing.element, read: () => timing.read()[0] };
  }
  if (field.goout) return gooutControl(field.goout, values);
  if (field.repair) {
    const group = node('div', undefined, 'draft-form');
    const time = textControl(values[0] ?? '', 'datetime-local');
    group.append(label(field.repair.name, time, true));
    const plans = attendance?.type === 'repair' ? attendance.plans : [];
    const options = plans.map(({key, label}) => ({ id: key, name: label }));
    const select = selectOptions(options, values[1] ?? '', '请选择班次');
    if (plans.length) {
      const selected = node('p', '', 'muted');
      const update = () => {
        const option = plans.find(({key}) => key === select.value);
        selected.textContent = option ? '补卡时刻 · ' + option.time : '';
      };
      select.onchange = update;
      time.oninput = () => { select.value = ''; select.disabled = true; update(); };
      update();
      group.append(label('补卡班次', select, true), selected);
    }
    return { element: group, read: () => [time.value, select.value] };
  }
  if (field.input === 'overtime') {
    const suite = field.overtime!;
    const group = node('fieldset', undefined, 'draft-form');
    group.append(node('legend', field.name + '时间 *'));
    const timing = attendanceControls([suite.start.label, suite.end.label], values, unit ?? suite.unit);
    group.append(timing.element);
    return { element: group, read: timing.read };
  }
  if (field.input === 'table') {
    const trip = field.trip;
    const group = node('fieldset', undefined, trip ? 'application-trip-group' : 'draft-form');
    group.append(node('legend', field.name + (field.required ? ' *' : '')));
    const rows = node('div', undefined, 'draft-form');
    const controls = new Map<HTMLElement, (readonly [string, FieldControl])[]>();
    const add = (initial: ApplicationValues) => {
      if (trip && controls.size >= maxTripLegs) throw new Error('最多填写 ' + maxTripLegs + ' 段行程。');
      const line = trip ? node('fieldset', undefined, 'application-leg') : node('div', undefined, 'draft-form');
      if (trip) line.append(node('legend', '单段行程'));
      const fields = field.children!.map((item) => [item.name, controlFor(item, initial[item.name])] as const);
      const columns = trip ? node('div', undefined, 'application-fields') : line;
      columns.append(...fields.map(([, control]) => control.element));
      if (trip) {
        const start = fields.find(([name]) => name === trip.from.name)?.[1].element;
        if (start) {
          const reminder = node('div', undefined, 'application-trip-inline-reminder');
          reminder.id = 'trip-timing-reminder-' + ++lastTripReminderId;
          reminder.setAttribute('role', 'status');
          reminder.hidden = true;
          reminder.append(node('strong', 'AI 提醒'), node('span'));
          start.classList.add('application-trip-start');
          start.append(reminder);
        }
        line.append(columns);
      }
      const remove = button(trip ? '删除此段' : '删除此行', async () => {
        controls.delete(line);
        line.remove();
        addRow.focus();
        group.dispatchEvent(new Event('input', { bubbles: true }));
      }, 'application-delete-row');
      line.append(remove);
      controls.set(line, fields);
      rows.append(line);
    };
    for (const row of Array.isArray(value) ? value : []) if (typeof row !== 'string') add(row);
    if (trip && !controls.size) add({});
    const addRow = button(trip?.action ?? '添加一行', async () => {
      add({});
      rows.lastElementChild?.querySelector<HTMLElement>('input, select')?.focus();
      group.dispatchEvent(new Event('input', { bubbles: true }));
    }, 'application-add-row');
    group.append(rows, addRow);
    const read = () => [...controls.values()].map(collectValues) as Array<Record<string, string | string[]>>;
    if (trip) {
      const update = () => {
        const reminders = new Map(tripTimingReminders(trip, read()).map(({ index, detail }) => [index, detail]));
        for (const [index, row] of [...controls.keys()].entries()) {
          const panel = row.querySelector<HTMLElement>('.application-trip-inline-reminder');
          const content = panel?.querySelector('span');
          if (!panel || !content) continue;
          const detail = reminders.get(index) ?? '';
          panel.hidden = !detail;
          if (content.textContent !== detail) content.textContent = detail;
          const input = tripStartInput(row);
          if (detail) input?.setAttribute('aria-describedby', panel.id);
          else input?.removeAttribute('aria-describedby');
        }
      };
      group.addEventListener('input', update);
      group.addEventListener('change', update);
      update();
    }
    return { element: group, read };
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

function collectValues(controls: ReadonlyArray<readonly [string, FieldControl, ...unknown[]]>): ApplicationValues {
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

function showOvertime(target: HTMLElement, quote: OvertimePreview) {
  const unit = quote.unit === 'hour' ? '小时' : '天';
  const section = node('section', undefined, 'draft-form');
  section.append(node('h2', '加班时长'));
  if (quote.amount > 0) section.append(node('p', '钉钉计算 · ' + quote.amount + ' ' + unit));
  for (const message of quote.messages) section.append(node('p', message, 'receipt'));
  const daily: HTMLInputElement[] = [];
  if (quote.needsDaily && !quote.confirmed) {
    section.append(node('p', '请按工作日核对时长（' + unit + '）。', 'muted'));
    for (const day of quote.days) {
      const time = day.from && day.to ? ' · ' + day.from + ' 至 ' + day.to : '';
      const input = textControl(day.amount > 0 ? String(day.amount) : '', 'number');
      input.min = '0';
      input.max = quote.unit === 'hour' ? '24' : '1';
      daily.push(input);
      section.append(label(day.date + time, input, true));
    }
  } else if (quote.days.length > 1) {
    const days = node('ul');
    days.append(...quote.days.map((day) => node('li', day.date + ' · ' + day.amount + ' ' + unit)));
    section.append(days);
  }
  const options = [{ id: 'vacation', name: '转调休' }, { id: 'charge', name: '加班费' }];
  const compensation = selectOptions(options, quote.compensation ?? '', '请选择');
  if (quote.manualCompensation && !quote.confirmed) section.append(label('加班补偿', compensation, true));
  if (quote.compensation) section.append(node('p', '加班补偿 · ' + options.find(({ id }) => id === quote.compensation)?.name));
  target.append(section);
  return () => ({ confirmed: true, daily: daily.map(({ value }) => value), compensation: compensation.value });
}

export function showApplicationCatalog(mount: HTMLElement) {
  mount.append(button('发起申请', async () => {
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

function applicationHeading(draft: ApplicationDraft, review: boolean) {
  const heading = node('header', undefined, 'application-heading');
  const info = node('div');
  const title = node('h1', draft.template.title);
  title.tabIndex = -1;
  info.append(title, node('p', '发起人 · ' + draft.applicant, 'muted'));
  const steps = node('ol', undefined, 'application-steps');
  steps.setAttribute('aria-label', '申请步骤');
  for (const [index, title] of ['填写申请', '核对并确认'].entries()) {
    const current = index === Number(review);
    const item = node('li', undefined, index === 0 && review ? 'application-step-done' : undefined);
    if (current) item.setAttribute('aria-current', 'step');
    const marker = node('span', index === 0 && review ? '✓' : String(index + 1));
    marker.setAttribute('aria-hidden', 'true');
    item.append(marker, node('strong', title));
    steps.append(item);
  }
  heading.append(info, steps);
  return heading;
}

function applicationCard(title: string, style = '') {
  const card = node('section', undefined, 'application-card' + (style ? ' ' + style : ''));
  card.append(node('h2', title));
  return card;
}

function itinerarySummary(field: ApplicationField, value: ApplicationValue | undefined, durations?: number[]) {
  const list = node('ol', undefined, 'application-itinerary');
  if (!Array.isArray(value)) return list;
  for (const [index, row] of value.entries()) {
    if (typeof row === 'string') continue;
    const cells = Object.fromEntries(field.children!.map((child) => [child.tripControl!.alias, row[child.name]]));
    if (!cells.departure && !cells.arrival) continue;
    const item = node('li');
    const path = [cells.departure || '待填出发城市', cells.arrival || '待填目的城市'].join(' → ');
    const transport = [cells.vehicle, cells.singleOrReturn].filter(Boolean).join(' · ');
    item.append(node('strong', path));
    if (transport) item.append(node('p', transport, 'muted'));
    if (cells.startTime || cells.endTime) {
      const dates = node('p', undefined, 'muted application-trip-dates');
      if (cells.startTime) dates.append(node('span', String(cells.startTime)));
      if (cells.startTime && cells.endTime) dates.append(' 至 ');
      if (cells.endTime) dates.append(node('span', String(cells.endTime)));
      item.append(dates);
    }
    if (durations?.[index] !== undefined) item.append(node('p', durations[index] + ' 天', 'application-trip-duration'));
    list.append(item);
  }
  return list;
}

export async function showApplication(ref: string, target: HTMLElement): Promise<boolean> {
  if (!ref.startsWith(applicationPrefix)) return false;
  const render = (draft: ApplicationDraft, editing = draft.phase !== 'ready' && !draft.tripReview
    && !(draft.leavePreview && (!draft.review || draft.review.source === 'template'))) => {
    const { revision } = draft;
    target.classList.add('application-view');
    target.replaceChildren(applicationHeading(draft, !editing));
    const feedback = node('p', draft.message, 'application-feedback receipt');
    feedback.setAttribute('role', 'status');
    target.append(feedback);
    if (draft.phase === 'submitted' || draft.phase === 'uncertain' || draft.phase === 'submitting') {
      if (draft.phase === 'submitting') feedback.textContent = '正在提交到钉钉…';
      if (draft.instance) target.append(node('p', '钉钉单号 · ' + draft.instance.id),
        button('打开钉钉原单', () => openResource(draft.instance!)));
      return;
    }
    const footer = node('footer', undefined, 'actions application-actions');
    const cancel = button('取消申请', async () => {
      await call('cancelApplication', { revision });
      target.replaceChildren(node('h1', '已取消'), node('p', '临时表单已丢弃。', 'muted'));
    }, 'application-cancel');
    const preview = async (values: ApplicationValues, department: string, people: Record<string, string[]>, overtime?: unknown) => {
      feedback.textContent = '';
      try {
        render(await call<ApplicationDraft>('previewApplication', { revision, values: JSON.stringify(values), department,
          people: JSON.stringify(people), ...(overtime === undefined ? {} : { overtime: JSON.stringify(overtime) }) }));
        if (target.querySelector('.application-steps li:nth-child(2)[aria-current]')) {
          target.querySelector('h1')?.focus({ preventScroll: true });
          window.scrollTo(0, 0);
        }
      } catch (error) {
        feedback.textContent = error instanceof Error ? error.message : '申请预览失败，请重试。';
        feedback.tabIndex = -1;
        feedback.focus();
      }
    };
    const grid = node('div', undefined, 'application-grid');
    const body = node('div', undefined, 'application-body');
    const aside = node('aside', undefined, 'application-aside');
    grid.append(body, aside);
    target.append(grid);
    footer.append(cancel);
    if (!editing && (draft.phase === 'ready' || draft.leavePreview || draft.tripReview)) {
      const trip = draft.tripReview;
      const heading = trip ? '核对出差申请' : draft.phase === 'ready' ? '核对后提交' : '核对请假信息';
      const card = applicationCard(heading);
      body.append(card);
      const checklist = node('dl', undefined, 'application-review-fields');
      const fileChecklist = node('dl', undefined, 'application-review-files');
      const department = node('div');
      department.append(node('dt', '发起部门'), node('dd', draft.departments.find(({ id }) => id === draft.department)?.name ?? ''));
      checklist.append(department);
      const tripCard = trip ? applicationCard('核对行程') : undefined;
      const tripField = trip && draft.fields.find(({ name }) => name === trip.field);
      const leave = draft.leavePreview;
      if (leave) {
        for (const [name, text] of [
          ['假种', leave.name], ['请假时间', leave.from + ' 至 ' + leave.to], ['请假时长', leave.amount + ' ' + leave.unit + ' · 钉钉计算'],
        ]) {
          const row = node('div');
          row.append(node('dt', name), node('dd', text));
          checklist.append(row);
        }
      }
      for (const [name, value] of Object.entries(draft.values)) {
        const field = draft.fields.find((field) => field.name === name);
        if (field?.input === 'leave' || field?.input === 'repair') continue;
        const row = node('div');
        if (field?.trip && trip?.field === name && Array.isArray(value)) {
          tripCard?.append(node('p', field.trip.days.name + ' · ' + trip.days + ' 天 · 钉钉计算', 'application-total'),
            itinerarySummary(field, value, trip.durations));
          continue;
        } else if (field?.goout && Array.isArray(value)) {
          const [category, start, end, ...travelers] = value as string[];
          const type = field.goout.options.find(({id}) => id === category);
          row.append(node('dt', '外出时间'), node('dd', [type?.name, `${start} 至 ${end}`, travelers.length ? '同行人 · ' + travelers.join('、') : ''].filter(Boolean).join(' · ')));
        } else if ((field?.input === 'image' || field?.input === 'attachment') && Array.isArray(value)) {
          const names = (value as string[]).flatMap((id) => draft.fileNames?.[id] ?? []);
          if (names.length) {
            const list = node('ul', undefined, 'application-file-list');
            list.append(...names.map((name) => {
              const file = node('li');
              file.append(fileName(name));
              return file;
            }));
            const detail = node('dd');
            detail.append(list);
            row.append(node('dt', name), detail);
            fileChecklist.append(row);
          }
          continue;
        } else {
          const overtime = field?.input === 'overtime';
          if (field?.input === 'textarea' || field?.input === 'table') row.classList.add('application-review-wide');
          row.append(node('dt', overtime ? '加班时间' : name), node('dd', overtime && Array.isArray(value) ? value.join(' 至 ') : formatValue(value)));
        }
        checklist.append(row);
      }
      card.append(checklist);
      if (fileChecklist.childElementCount) {
        const attachments = applicationCard('随单文件');
        attachments.append(fileChecklist);
        body.append(attachments);
      }
      if (tripCard) body.append(tripCard);
      if (draft.overtimePreview) showOvertime(card, draft.overtimePreview);
      showAttendanceReview(card, draft.attendanceReview);
      if (draft.review) appendRoute(aside, draft);
      else aside.append(applicationCard('审批路径待核对', 'application-route-card'));
      if (tripField?.trip) {
        const reminders = tripTimingReminders(tripField.trip, draft.values[tripField.name]);
        if (reminders.length) {
          const reminderCard = applicationCard('AI 核对提醒', 'application-trip-reminder-card');
          const reminderTitle = reminderCard.querySelector('h2')!;
          reminderTitle.id = 'application-trip-reminder-title';
          reminderCard.setAttribute('aria-labelledby', reminderTitle.id);
          reminderCard.append(node('p', '仅在 WorkStudio 显示', 'muted application-trip-reminder-context'));
          const list = node('ul');
          for (const { index, title, detail } of reminders) {
            const item = node('li');
            item.append(node('h3', title), node('p', detail, 'muted'),
              button('查看第 ' + (index + 1) + ' 段行程', async () => {
                render(draft, true);
                tripStartInput(target.querySelectorAll('.application-leg')[index])?.focus();
              }, 'application-trip-reminder-link'));
            list.append(item);
          }
          reminderCard.append(list);
          aside.append(reminderCard);
        }
      }
      const optional = draft.fields.filter((field) => field.input === 'unavailable' && !field.required);
      if (optional.length) card.append(node('p', '未随单提交的选填字段 · ' + optional.map(({ name }) => name).join('、'), 'muted'));
      const back = button('返回修改', async () => {
        render(draft, true);
        target.querySelector('h1')?.focus({ preventScroll: true });
        window.scrollTo(0, 0);
      });
      if (trip && draft.review) {
        footer.prepend(node('p', '已生成预览，申请尚未提交。', 'muted'));
        footer.append(back);
        target.append(footer);
        return;
      }
      if (draft.phase !== 'ready') {
        footer.append(back, button('重试获取审批人', () => preview(draft.values, draft.department, {}), 'primary'));
        target.append(footer);
        return;
      }
      const hasFiles = Object.values(draft.fileNames ?? {}).length > 0;
      const submit = button('确认提交到钉钉', async () => {
        cancel.disabled = back.disabled = true;
        submit.textContent = '提交中…';
        feedback.textContent = hasFiles ? '正在上传文件并核验审批路径…' : '正在提交到钉钉…';
        try {
          render(await call<ApplicationDraft>('confirmApplication', { revision }));
          target.querySelector('h1')?.focus({ preventScroll: true });
          window.scrollTo(0, 0);
        } catch (error) {
          feedback.textContent = '';
          throw error;
        } finally {
          submit.textContent = '确认提交到钉钉';
          cancel.disabled = back.disabled = false;
        }
      }, 'primary');
      footer.append(back, submit);
      target.append(footer);
      return;
    }
    const form = node('div', undefined, 'application-fields');
    const card = applicationCard('申请信息');
    card.append(form);
    body.append(card);
    const department = selectOptions(draft.departments, draft.department, '选择所属部门');
    const files = editApplicationFiles(draft);
    const fields = draft.fields.map((field) => {
      const value = draft.values[field.name];
      const control = files.controls.get(field.name)
        ?? controlFor(field, value, draft.overtimeUnit, draft.leaveTypes, draft.attendanceReview);
      return [field.name, control, field] as const;
    });
    form.append(label('发起部门', department, true));
    if (files.pending) {
      files.pending.classList.add('application-field-wide');
      form.append(files.pending);
    }
    let tripEditor: readonly [string, FieldControl, ApplicationField] | undefined;
    let fileGroup: HTMLDivElement | undefined;
    for (const entry of fields) {
      const [, control, field] = entry;
      const element = control.element;
      if (field.input === 'image' || field.input === 'attachment') {
        if (!fileGroup) {
          fileGroup = node('div', undefined, 'application-file-fields application-field-wide');
          form.append(fileGroup);
        }
        fileGroup.append(element);
        continue;
      }
      fileGroup = undefined;
      if (field.trip) {
        const leg = applicationCard('行程安排');
        leg.append(element);
        body.append(leg);
        tripEditor = entry;
      } else if (!field.required && field.input === 'textarea' && /备注|补充/.test(field.name)) {
        const optional = node('details', undefined, 'application-card application-optional');
        optional.open = Boolean(draft.values[field.name]);
        optional.append(node('summary', field.name + '（选填）'), element);
        body.append(optional);
      } else {
        if (field.tripControl?.alias === 'reason' || !['text', 'number', 'select', 'date', 'datetime'].includes(field.input)) {
          element.classList.add('application-field-wide');
        }
        form.append(element);
      }
    }
    if (tripEditor) {
      const summary = applicationCard('行程摘要', 'application-route-card');
      const content = node('div');
      summary.append(content);
      const update = () => {
        const list = itinerarySummary(tripEditor[2], tripEditor[1].read());
        content.replaceChildren(list.childElementCount ? list : node('p', '填写出发地和目的地后，行程将显示在这里。', 'muted'));
      };
      tripEditor[1].element.addEventListener('input', update);
      tripEditor[1].element.addEventListener('change', update);
      update();
      aside.append(summary);
    }
    const blocked = blockingFields(draft.fields);
    if (blocked.length) feedback.textContent = '请在钉钉完成这些必填字段 · ' + blocked.map(({ name }) => name).join('、');
    const confirmOvertime = draft.overtimePreview && showOvertime(body, draft.overtimePreview);
    if (draft.attendanceReview?.type === 'goout') showAttendanceReview(body, draft.attendanceReview);
    const hasOvertime = draft.fields.some((field) => field.input === 'overtime');
    const route = draft.review ? appendRoute(aside, draft, editing) : [];
    if (!blocked.length) {
      const readPeople = () => Object.fromEntries(route.map(({ key, input }) => [key, split(input.value)]));
      if (hasOvertime && confirmOvertime) {
        footer.append(button('重新计算时长', () => preview(collectValues(fields), department.value, readPeople())));
      }
      const findingRepair = draft.fields.some((field) => field.repair) && draft.attendanceReview?.type !== 'repair';
      const caption = findingRepair ? '查找补卡班次' : !hasOvertime || draft.overtimePreview?.confirmed ? '核对并预览'
        : confirmOvertime ? '确认时长并核对审批' : '计算加班时长';
      footer.append(button(caption, () =>
        preview(collectValues(fields), department.value, readPeople(), confirmOvertime?.()), 'primary'));
    }
    target.append(footer);
  };
  render(await call<ApplicationDraft>('applicationDraft'));
  return true;
}

function showAttendanceReview(target: HTMLElement, review: AttendanceReview | undefined) {
  if (!review) return;
  if (review.type === 'goout') target.append(node('h2', '外出时长'), node('p', `钉钉计算 · ${review.amount} ${review.unit}`));
  else if (review.selected) target.append(node('h2', '补卡班次'), node('p', review.selected.label), node('p', '补卡时刻 · ' + review.selected.time));
}

function appendRoute(target: HTMLElement, draft: ApplicationDraft, edit = false) {
  const review = draft.review!;
  const section = applicationCard(review.source === 'template' ? '模板审批人' : '审批路径', 'application-route-card');
  const lines = node('ol', undefined, 'application-route');
  const addLine = (line: string) => {
    const separator = line.indexOf(' · ');
    const item = node('li');
    item.append(node('strong', separator < 0 ? line : line.slice(0, separator)));
    if (separator >= 0) item.append(node('span', line.slice(separator + 3), 'muted'));
    lines.append(item);
  };
  review.lines.forEach(addLine);
  section.append(lines);
  const controls = review.nodes.flatMap(({ key, name, required, defaults }) => {
    const value = (review.people[key] ?? []).join('、');
    if (!edit) {
      const display = value || defaults?.join('、');
      if (display) addLine(name + ' · ' + display);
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
