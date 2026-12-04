import { button, call, node, startLivePage } from './live-page.js';
import type { Confirmation, TestAction, TestField, TestForm, TestPerson } from './test-contract.js';

const actions = { approve: '通过', reject: '拒绝', transfer: '转交' } as const;
type Review = Exclude<TestAction, 'create'>;
type Options = { configured: boolean; enabled: boolean; people: TestPerson[] };
type Receipt = { title: string; instance: string };

function labelled(label: string, input: HTMLElement): HTMLLabelElement {
  const field = node('label');
  const name = node('span', label);
  name.id = 'test-field-' + String(labelledFieldId++);
  input.setAttribute('aria-labelledby', name.id);
  field.append(name, input);
  return field;
}

let labelledFieldId = 0;

function picker(options: TestPerson[], prompt: string): HTMLSelectElement {
  const select = node('select');
  const placeholder = node('option', prompt);
  placeholder.value = '';
  select.append(placeholder);
  for (const { id, name } of options) {
    const option = node('option', name);
    option.value = id;
    select.append(option);
  }
  select.required = true;
  return select;
}

function inputFor(field: TestField): HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement {
  if (field.options) {
    const input = picker(field.options.map((name) => ({ name, id: name })), '请选择');
    input.required = field.required;
    return input;
  }
  if (field.input === 'textarea') {
    const input = node('textarea');
    input.required = field.required;
    return input;
  }
  const input = node('input');
  input.type = field.input;
  if (field.input === 'number') input.step = 'any';
  input.required = field.required;
  return input;
}

function openDialog(title: string) {
  const dialog = node('dialog');
  const heading = node('h2', title);
  heading.id = 'test-dialog-title';
  dialog.setAttribute('aria-labelledby', heading.id);
  const body = node('div');
  const error = node('p');
  error.className = 'test-dialog-error';
  error.setAttribute('role', 'alert');
  const footer = node('footer', undefined, 'actions');
  const cancel = button('取消', async () => dialog.close());
  let busy = false;
  dialog.addEventListener('cancel', (event) => { if (busy) event.preventDefault(); });
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  dialog.append(heading, body, error, footer);
  document.body.append(dialog);
  dialog.showModal();

  function step(label: string, run: () => Promise<void>): void {
    error.textContent = '';
    const next = button(label, async () => {
      error.textContent = '';
      busy = true;
      cancel.disabled = true;
      try { await run(); }
      catch (failure) { error.textContent = failure instanceof Error ? failure.message : '钉钉操作失败。'; }
      finally { busy = false; cancel.disabled = false; }
    }, 'primary');
    footer.replaceChildren(cancel, next);
  }

  return { dialog, heading, body, step };
}

type Dialog = ReturnType<typeof openDialog>;

function receipt(mount: HTMLElement, result: Receipt, keep = false): void {
  const note = node('p', result.title + '。实例编号 ' + result.instance, 'receipt');
  note.setAttribute('role', 'status');
  if (keep) mount.append(note);
  else mount.replaceChildren(note);
}

function showConfirmation(view: Dialog, plan: Confirmation, label: string, saved: (result: Receipt) => void): void {
  const token = plan.confirmationSecret;
  if (!token) throw new Error('当前操作还未生成确认凭证。');
  view.heading.textContent = plan.title;
  const lines = node('ul', undefined, 'test-confirmation');
  lines.append(...plan.lines.map((line) => node('li', line)));
  view.body.replaceChildren(lines, node('p', '确认后将写入真实钉钉。此确认 3 分钟内有效。', 'muted'));
  view.step(label, async () => {
    const result = await call<Receipt>('confirmTestAction', { confirmationSecret: token });
    view.dialog.close();
    saved(result);
  });
}

async function startApplication(mount: HTMLElement): Promise<void> {
  const schema = await call<TestForm>('testForm');
  const view = openDialog('发起测试申请 · ' + schema.title);
  const form = node('form', undefined, 'draft-form');
  form.addEventListener('submit', (event) => event.preventDefault());
  const department = picker(schema.departments, '选择本人所在部门');
  form.append(labelled('发起部门', department));
  const fields = schema.fields.map((field) => ({ name: field.name, input: inputFor(field) }));
  form.append(...fields.map(({ name, input }) => labelled(name, input)));
  view.body.append(form);
  async function preview(selections: Record<string, string> = {}) {
    const plan = await call<Confirmation>('prepareTestCreate', {
      department: department.value,
      values: JSON.stringify(Object.fromEntries(fields.map(({ name, input }) => [name, input.value]))),
      selections: JSON.stringify(selections),
    });
    if (plan.selections?.length) {
      const routing = node('form', undefined, 'draft-form');
      routing.addEventListener('submit', (event) => event.preventDefault());
      const choices = plan.selections.map(({ key, name, required }) => {
        const select = picker(plan.people ?? [], required ? '选择测试处理人' : '不设置');
        select.required = required;
        routing.append(labelled(name, select));
        return { key, select };
      });
      view.heading.textContent = plan.title;
      view.body.replaceChildren(routing);
      view.step('核对申请', async () => {
        if (routing.reportValidity()) await preview(Object.fromEntries(choices.map(({ key, select }) => [key, select.value])));
      });
      return;
    }
    showConfirmation(view, plan, '确认发起', (result) => receipt(mount, result, true));
  }
  view.step('预测流程并核对', async () => { if (form.reportValidity()) await preview(); });
}

async function startReview(mount: HTMLElement, action: Review, people: TestPerson[]): Promise<void> {
  const view = openDialog(actions[action] + '测试单');
  const form = node('form', undefined, 'draft-form');
  form.addEventListener('submit', (event) => event.preventDefault());
  const remark = node('textarea');
  remark.required = action === 'reject';
  remark.maxLength = 500;
  const recipient = action === 'transfer' ? picker(people, '选择转交对象') : undefined;
  if (recipient) form.append(labelled('转交给', recipient));
  form.append(labelled(action === 'reject' ? '拒绝理由' : '备注（选填）', remark));
  view.body.append(form);
  view.step('核对操作', async () => {
    if (!form.reportValidity()) return;
    const plan = await call<Confirmation>('prepareTestReview', {
      action, remark: remark.value, recipient: recipient?.value ?? '',
    });
    showConfirmation(view, plan, '确认' + actions[action], (result) => receipt(mount, result));
  });
}

startLivePage(async (view, mount) => {
  if (view === 'pending' || view === 'copied') return;
  const options = await call<Options>('testOptions');
  if (view === 'submitted') {
    if (!options.configured) {
      mount.append(node('p', '尚未指定钉钉测试流程，写入已关闭。', 'agent-hint'));
      return;
    }
    const controls = node('div', undefined, 'actions');
    controls.append(button('发起测试申请', () => startApplication(mount)));
    mount.append(controls);
    return;
  }
  if (!options.enabled) return;
  const controls = node('div', undefined, 'actions');
  controls.append(button('通过', () => startReview(mount, 'approve', options.people), 'primary'),
    button('拒绝', () => startReview(mount, 'reject', options.people), 'danger'));
  if (options.people.length) controls.append(button('转交', () => startReview(mount, 'transfer', options.people)));
  mount.append(controls);
}, true);
