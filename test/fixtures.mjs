// Fake GitHub. makeApi(routes) returns an api(path) that answers from a map; unknown paths are 404.
export const NOW = Date.parse('2026-12-23T12:00:00Z');
const H = 3600 * 1000;
export const ago = (hours) => new Date(NOW - hours * H).toISOString();

export function makeApi(routes) {
  const calls = [];
  const api = async (p) => {
    calls.push(p);
    const key = Object.keys(routes).find((k) => (k.endsWith('*') ? p.startsWith(k.slice(0, -1)) : k === p));
    const r = key ? routes[key] : { status: 404, body: { message: 'Not Found' } };
    const res = typeof r === 'function' ? r(p) : r;
    return { status: res.status ?? 200, headers: res.headers ?? {}, body: res.body };
  };
  api.calls = calls;
  return api;
}

const B = 'repos/o/r';
export const ok = (body) => ({ status: 200, body });
const notProtected = { status: 404, body: { message: 'Branch not protected' } };

// A repo with nothing in it.
export const emptyRepoRoutes = () => ({
  [B]: ok({ default_branch: 'main' }),
  [`${B}/branches/main/protection`]: notProtected,
  [`${B}/rulesets`]: ok([]),
  [`${B}/rules/branches/main`]: ok([]),
  [`${B}/git/trees/main?recursive=1`]: { status: 409, body: { message: 'Git Repository is empty.' } },
  [`${B}/actions/workflows?per_page=1`]: ok({ total_count: 0, workflows: [] }),
  [`${B}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=1`]: ok([]),
  [`${B}/branches?per_page=100&page=1`]: ok([]),
});

// A repo with no PRs and no workflows but a few files and one branch.
export const noPrRoutes = () => ({
  ...emptyRepoRoutes(),
  [`${B}/git/trees/main?recursive=1`]: ok({ truncated: false, tree: [{ path: 'README.md' }, { path: 'CLAUDE.md' }, { path: '.github/CODEOWNERS' }] }),
  [`${B}/branches?per_page=100&page=1`]: ok([{ name: 'main', commit: { sha: 'a' } }]),
});
