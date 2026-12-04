/** Long Tail's HTTP API as the scripts use it: sign in once, then call. Env: BASE_URL, LT_USERNAME, LT_PASSWORD. */

const BASE_URL = process.env.BASE_URL || 'http://localhost:3000';
let token = '';

export async function api(method: string, path: string, body?: unknown): Promise<any> {
  const res = await fetch(`${BASE_URL}/api${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(`${method} ${path} -> ${res.status}: ${JSON.stringify(data)}`), { status: res.status, data });
  return data;
}

export async function signIn(): Promise<void> {
  const { LT_USERNAME: username, LT_PASSWORD: password } = process.env;
  if (!username || !password) throw new Error('set LT_USERNAME and LT_PASSWORD in .env');
  token = (await api('POST', '/auth/login', { username, password })).token;
}
