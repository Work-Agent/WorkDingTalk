import { object } from './dws.js';
import { records } from './live-data.js';

type ContactDirectory = {
  searchPerson(profile: string, name: string): Promise<Record<string, unknown>>;
  person(profile: string, id: string): Promise<Record<string, unknown>>;
};

export async function resolveOrganizationPerson(directory: ContactDirectory, owner: { profile: string; corpId: string; corpName: string }, name: string) {
  const entries = records((await directory.searchPerson(owner.profile, name)).result);
  const ids = new Set(entries.filter((row) => [row.title, object(row.meta)?.name, object(row.actor)?.name].includes(name))
    .map((row) => String(row.userId ?? object(row.meta)?.staffId ?? '')).filter((id) => /^[A-Za-z0-9_-]{1,160}$/.test(id)));
  if (ids.size !== 1) throw new Error('无法唯一确定「' + name + '」，请核对钉钉通讯录中的姓名。');
  const id = [...ids][0]!;
  const person = records(await directory.person(owner.profile, id)).find((row) => {
    const matchesCompany = row.corpId === owner.corpId || row.orgId === owner.corpId
      || (row.corpId === undefined && owner.corpName !== '' && row.orgName === owner.corpName);
    return (row.orgUserId ?? row.userId) === id && matchesCompany && (row.orgUserName ?? row.userName ?? row.name) === name;
  });
  if (!person) throw new Error('无法核验「' + name + '」属于当前钉钉组织。');
  return id;
}
