import { rcaFieldName, rcaFieldOption } from '../src/github-event.mjs';

export const issueFieldApiVersion = '2026-03-10';

export function issueFieldSettings(repo) {
  return repo.owner.type === 'User'
    ? 'https://github.com/settings/issue-fields'
    : `https://github.com/organizations/${repo.owner.login}/settings/issue-fields`;
}

export async function ensureIssueField(gh, repo, user) {
  let route;
  if (repo.owner.type === 'Organization') {
    route = `orgs/${repo.owner.login}/issue-fields`;
  } else if (repo.owner.type === 'User' && repo.owner.id === user.id) {
    route = 'user/issue-fields';
  } else {
    throw Error('The repository owner must configure its GitHub Issue field.');
  }
  const fields = await gh(route, undefined, undefined, issueFieldApiVersion);
  const existing = fields.find(({ name }) => name === rcaFieldName);
  const field =
    existing ??
    (await gh(
      route,
      'POST',
      {
        name: rcaFieldName,
        description:
          'Select Codex to request Bug RCA in a configured private repository.',
        data_type: 'single_select',
        visibility: 'restricted',
        options: [{ name: rcaFieldOption, color: 'blue', priority: 1 }],
      },
      issueFieldApiVersion,
    ));
  if (
    field.name !== rcaFieldName ||
    field.data_type !== 'single_select' ||
    field.visibility !== 'restricted' ||
    field.options?.length !== 1 ||
    field.options[0].name !== rcaFieldOption ||
    !Number.isSafeInteger(field.id) ||
    field.id < 1 ||
    !Number.isSafeInteger(field.options[0].id) ||
    field.options[0].id < 1
  ) {
    throw Error(
      `GitHub Issue field “${rcaFieldName}” must be a restricted single-select with Codex as its only option. Check the owner’s Issue field settings.`,
    );
  }
  return { id: field.id, optionId: field.options[0].id };
}
