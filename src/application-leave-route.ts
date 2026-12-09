import { object } from './dws.js';
import { records } from './live-data.js';

type Row = Record<string, unknown>;
type Directory = {
  self(profile: string): Promise<Row>;
  person(profile: string, id: string): Promise<Row>;
  department(profile: string, id: string): Promise<Row>;
  labelMembers(profile: string, id: string): Promise<Row>;
};
type Applicant = { profile: string; userId: string; corpId: string; corpName: string };

function key(value: unknown): string {
  if (typeof value === 'number' && Number.isSafeInteger(value)) value = String(value);
  if (typeof value === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(value)) return value;
  throw new Error('钉钉模板的流程标识无法核对。');
}

function objectRows(value: unknown): Row[] {
  if (!Array.isArray(value)) throw new Error('钉钉模板缺少可核对的流程配置。');
  return value.map((item) => {
    const row = object(item);
    if (!row) throw new Error('钉钉模板包含未识别的审批规则。');
    return row;
  });
}

function matchesRange(rule: Row, amount: number) {
  const bounds = [
    ['lowerBound', (n: number) => amount >= n],
    ['lowerBoundNotEqual', (n: number) => amount > n],
    ['upperBoundEqual', (n: number) => amount <= n],
    ['upperBound', (n: number) => amount < n],
    ['boundEqual', (n: number) => amount === n],
  ] as const;
  const active = bounds.filter(([name]) => rule[name] !== '' && rule[name] != null);
  if (!active.length || active.some(([name]) => !/^\d+(?:\.\d+)?$/.test(String(rule[name])))) {
    throw new Error('钉钉模板的请假时长区间无法核对。');
  }
  return active.every(([name, test]) => test(Number(rule[name])));
}

// Only describe an approval path when all selected rules can be read from DingTalk.
// The result is for review: it must never be used as authorization to create an instance.
export async function leaveTemplateApprovers(
  directory: Directory, owner: Applicant, definition: unknown,
  departmentId: string, componentId: string, durations: readonly number[],
) {
  const root = object(typeof definition === 'string' ? JSON.parse(definition) : definition);
  if (root?.type !== 'start' || root.nodeId !== 'sid-startevent') throw new Error('无法核对钉钉模板的发起节点。');
  const self = records(await directory.self(owner.profile)).find((row) =>
    row.corpId === owner.corpId && (row.orgUserId ?? row.userId) === owner.userId);
  const department = objectRows(self?.depts).find((row) => String(row.deptId) === departmentId);
  if (!department) throw new Error('无法核对发起人的所属部门。');
  const labels = new Set(objectRows(self?.labels).map((item) => key(item.labelId ?? item.id)));
  const deptPaths = new Map<string, Promise<string>>();
  function path(id: string) {
    const pending = deptPaths.get(id);
    if (pending) return pending;
    const result = directory.department(owner.profile, id).then((response) => {
      const row = records(response).find((item) => String(item.deptId) === id && typeof item.deptPathName === 'string');
      if (!row?.deptPathName) throw new Error('无法核对请假流程条件涉及的部门。');
      return String(row.deptPathName);
    });
    deptPaths.set(id, result);
    return result;
  }

  async function matches(rule: Row, amount: number) {
    if (rule.type === 'dingtalk_actioner_range_condition' && rule.paramKey === componentId + '__duration') {
      return matchesRange(rule, amount);
    }
    if (rule.type !== 'dingtalk_actioner_dept_condition') throw new Error('请假模板包含需要钉钉实时预测的分支。');
    for (const entry of objectRows(rule.conds)) {
      const id = key(entry.value);
      if (entry.type === 'user' && id === owner.userId) return true;
      if (entry.type === 'label' && labels.has(id)) return true;
      if (entry.type === 'dept') {
        if (id === departmentId) return true;
        const [active, target] = await Promise.all([path(departmentId), path(id)]);
        if (active.startsWith(target)) throw new Error('请假模板的上级部门条件需要钉钉实时预测。');
      } else if (entry.type !== 'user' && entry.type !== 'label') {
        throw new Error('请假模板包含未识别的组织范围条件。');
      }
    }
    return false;
  }

  async function selected(branches: Row[], amount: number) {
    for (const branch of branches) {
      if (branch.type !== 'condition') throw new Error('请假模板包含未识别的流程分支。');
      if (branch.isdefault === true || branch.isdefault === 'true') return branch;
      const groups = object(branch.properties)?.conditions;
      if (!Array.isArray(groups)) throw new Error('请假模板缺少分支条件。');
      for (const group of groups) {
        const rules = objectRows(group);
        if (!rules.length || (await Promise.all(rules.map((rule) => matches(rule, amount)))).every(Boolean)) return branch;
      }
    }
    throw new Error('未能匹配可核验的请假审批分支。');
  }

  async function collect(node: Row | undefined, depth: number): Promise<Row[]> {
    if (!node) return [];
    if (depth > 30) throw new Error('请假模板的审批路径过深。');
    const next = object(node.childNode);
    if (node.type === 'route') {
      const branches = objectRows(node.conditionNodes);
      // If either of the server-provided hour/day quantities changes the branch, only the
      // actual forecast can decide which unit this template uses for its duration condition.
      const routes = await Promise.all(durations.map((amount) => selected(branches, amount)));
      if (routes.some((branch) => branch !== routes[0])) throw new Error('请假时长命中了不同条件，需钉钉实时确定审批人。');
      return [...await collect(object(routes[0]?.childNode), depth + 1), ...await collect(next, depth + 1)];
    }
    if (node.type === 'approver') return [node, ...await collect(next, depth + 1)];
    if (node.type === 'start' || node.type === 'notifier') return collect(next, depth + 1);
    throw new Error('请假模板的审批节点需要由钉钉实时核对。');
  }

  async function people(rule: Row): Promise<string[]> {
    if (rule.type === 'target_label') {
      const response = await directory.labelMembers(owner.profile, key(rule.labels));
      const result = object(response.result ?? response.data ?? response);
      const groups = objectRows(result?.labelUserList);
      if (result?.success !== true || !groups.length) throw new Error('未能读取审批角色当前成员。');
      return groups.flatMap((group) => {
        const members = records(group).filter((row) => row.userId && typeof row.name === 'string' && row.name);
        if (!members.length) throw new Error('未能核对审批角色成员的姓名。');
        return members.map(({ name }) => String(name));
      });
    }
    if (rule.type === 'target_approval') {
      return Promise.all(objectRows(rule.approvals).map(async (approval) => {
        const id = key(approval.workNo);
        const person = records(await directory.person(owner.profile, id)).find((row) =>
          String(row.orgUserId ?? row.userId) === id && (row.corpId === owner.corpId || row.orgId === owner.corpId ||
            Boolean(owner.corpName && row.orgName === owner.corpName && row.corpId === undefined)));
        const name = person?.orgUserName ?? person?.name;
        if (typeof name !== 'string' || !name) throw new Error('未能核对模板指定的审批人。');
        return name;
      }));
    }
    throw new Error('请假审批人需要由钉钉实时确定。');
  }

  const approvers = await collect(root, 0);
  const lines = await Promise.all(approvers.map(async ({ name, properties }) => {
    const rules = objectRows(object(properties)?.actionerRules);
    const names = [...new Set((await Promise.all(rules.map(people))).flat())];
    if (!names.length) throw new Error('钉钉模板未指定可核对的审批人。');
    return (typeof name === 'string' && name ? name : '审批人') + ' · ' + names.join('、');
  }));
  if (!lines.length) throw new Error('未能从钉钉模板核对审批人。');
  return lines;
}
