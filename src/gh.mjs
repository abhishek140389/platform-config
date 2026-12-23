// Thin wrapper over `gh api`. GET only: anything else is refused before a process starts.
import { execFile } from 'node:child_process';

// Allowed paths: repos/<owner>/<repo>[/...][?query]. Owner and repo use GitHub name characters only.
const PATH_OK = /^repos\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(\/[^\s]*)?$/;

export function assertReadOnly({ method = 'GET', path = '', extraArgs = [] } = {}) {
  if (String(method).toUpperCase() !== 'GET') throw new Error(`refused: only GET is allowed, got ${method}`);
  if (extraArgs.length) throw new Error('refused: extra gh arguments are not allowed');
  if (typeof path !== 'string' || !path || /\s/.test(path)) throw new Error(`refused: bad path ${JSON.stringify(path)}`);
  if (/^-|^\/|^[a-z][a-z0-9+.-]*:/i.test(path)) throw new Error(`refused: path must start with repos/, got ${JSON.stringify(path)}`);
  if (/^\/?graphql/i.test(path)) throw new Error('refused: graphql is not allowed (it is POST)');
  if (/%2e/i.test(path)) throw new Error('refused: encoded dots are not allowed in paths');
  const [pathOnly] = path.split('?');
  const [, owner, repo] = pathOnly.split('/');
  if (!PATH_OK.test(pathOnly) || /^\.+$/.test(owner) || /^\.+$/.test(repo) || pathOnly.split('/').some((seg) => seg === '..' || seg === '.') || pathOnly.includes('//')) {
    throw new Error(`refused: path is not repos/<owner>/<repo>[/...]: ${JSON.stringify(path.slice(0, 60))}`);
  }
}

// Parse the output of `gh api -i`: status line, headers, blank line, body.
export function parseResponse(raw) {
  const split = raw.search(/\r?\n\r?\n/);
  const head = split === -1 ? raw : raw.slice(0, split);
  const bodyText = split === -1 ? '' : raw.slice(split).replace(/^\r?\n\r?\n/, '');
  const lines = head.split(/\r?\n/);
  const status = Number((lines[0].match(/\s(\d{3})\b/) || [])[1]) || 0;
  const headers = {};
  for (const l of lines.slice(1)) {
    const i = l.indexOf(':');
    if (i > 0) headers[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim();
  }
  let body = null;
  try {
    body = bodyText.trim() ? JSON.parse(bodyText) : null;
  } catch {
    body = null;
  }
  return { status, headers, body };
}

export async function ghApi(path, opts = {}) {
  assertReadOnly({ method: opts.method, path, extraArgs: opts.extraArgs });
  return new Promise((resolve, reject) => {
    execFile('gh', ['api', '--method', 'GET', '-i', '--', path], { maxBuffer: 64 * 1024 * 1024 }, (err, stdout) => {
      const res = parseResponse(stdout || '');
      if (res.status === 0) return reject(new Error(`gh api failed for ${path.split('?')[0]}: ${err ? err.code : 'no response'}`));
      resolve(res);
    });
  });
}
