import { object } from './dws.js';
import { records } from './live-data.js';

type ContactDirectory = {
  searchPerson(profile: string, name: string, dimension?: string): Promise<Record<string, unknown>>;
  person(profile: string, id: string): Promise<Record<string, unknown>>;
};

type Organization = { profile: string; corpId: string; corpName: string };
export type OrganizationPerson = { id: string; name: string; departments: string[]; departmentIds: string[]; organization: string };

export async function verifiedPeople(directory: Pick<ContactDirectory, 'person'>, owner: Organization, ids: string[]) {
  if (!ids.length) return [];
  const response = await directory.person(owner.profile, ids.join(','));
  if (response.success === false || response.ok === false) throw new Error('钉钉未确认人员身份。');
  const rows = records(response);
  return ids.flatMap((id): OrganizationPerson[] => {
    const matches = rows.filter((row) => (row.orgUserId ?? row.userId) === id && (row.corpId !== undefined
      ? row.corpId === owner.corpId : row.orgId === owner.corpId || (owner.corpName !== '' && row.orgName === owner.corpName)));
    const person = matches[0];
    const name = person?.orgUserName ?? person?.userName ?? person?.name;
    if (!person || matches.length !== 1 || typeof name !== 'string' || !name.trim()) return [];
    const details = records(person.depts);
    const departmentIds = details.map((row) => String(row.deptId ?? '')).sort();
    const departments = details.flatMap((row) => typeof row.deptName === 'string' ? [row.deptName] : []).sort();
    return [{ id, name, departments, departmentIds, organization: owner.corpName || String(person.orgName ?? owner.corpId) }];
  });
}

export async function organizationChoices(directory: ContactDirectory, owner: Organization, query: string) {
  const result = await directory.searchPerson(owner.profile, query, 'name,department');
  if (result.success === false || result.ok === false) throw new Error('无法查询钉钉通讯录。');
  const ids = new Set(records(result.result).map((row) => String(object(row.meta)?.staffId ?? row.userId ?? ''))
    .filter((id) => /^[A-Za-z0-9_-]{1,160}$/.test(id)));
  return verifiedPeople(directory, owner, [...ids].slice(0, 16));
}

export async function verifyChoice(directory: ContactDirectory, owner: Organization, choice: OrganizationPerson) {
  const [person] = await verifiedPeople(directory, owner, [choice.id]);
  if (JSON.stringify(person) !== JSON.stringify(choice)) throw new Error('所选人员或部门已变化，请重新选人。');
  return choice;
}

export async function resolveOrganizationPerson(directory: ContactDirectory, owner: Organization, name: string) {
  const entries = records((await directory.searchPerson(owner.profile, name)).result);
  const ids = new Set(entries.filter((row) => [row.title, object(row.meta)?.name, object(row.actor)?.name].includes(name))
    .map((row) => String(row.userId ?? object(row.meta)?.staffId ?? '')).filter((id) => /^[A-Za-z0-9_-]{1,160}$/.test(id)));
  if (ids.size !== 1) throw new Error('无法唯一确定「' + name + '」，请核对钉钉通讯录中的姓名。');
  const id = [...ids][0]!;
  const [person] = await verifiedPeople(directory, owner, [id]);
  if (person?.name !== name) throw new Error('无法核验「' + name + '」属于当前钉钉组织。');
  return id;
}
