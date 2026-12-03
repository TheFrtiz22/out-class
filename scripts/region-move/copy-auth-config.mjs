// OutClass region move, step 4: copy Auth settings (site URL, redirect URLs, email templates,
// SMTP host/sender, rate limits, MFA, password rules, CAPTCHA provider) to the new project.
// Run through copy-auth-config.sh. Uses the Supabase Management API with your personal access token.
// Read-only against the old project. Secrets the API doesn't return in full are listed for re-entry.
const { OLD_REF, NEW_REF, SUPABASE_ACCESS_TOKEN: token } = process.env;
const api = (ref, init = {}) =>
  fetch(`https://api.supabase.com/v1/projects/${ref}/config/auth`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  });

const res = await api(OLD_REF);
if (!res.ok) throw new Error(`Reading old Auth settings failed: ${res.status} ${await res.text()}`);
const config = await res.json();

const secretLike = /(secret|pass(word)?$|_token$|api_key$|private_key)/i;
const reenter = [];
const body = {};
for (const [key, value] of Object.entries(config)) {
  if (value === null || value === undefined) continue;
  if (secretLike.test(key)) {
    if (typeof value === 'string' && value && !/\*{3,}/.test(value)) body[key] = value;
    else if (value !== '') reenter.push(key);
    continue;
  }
  body[key] = value;
}
// Auth hooks: report which are on, and leave out the paid-plan-only hooks when they are off
// (sending even their "off" settings is refused on this plan).
const PAID_ONLY_HOOKS = ['password_verification_attempt', 'mfa_verification_attempt'];
const enabledHooks = Object.keys(config)
  .filter((k) => /^hook_.+_enabled$/.test(k) && config[k] === true)
  .map((k) => k.slice(5, -8));
console.log(enabledHooks.length
  ? `Hooks on in the old project: ${enabledHooks.map((h) => `${h} -> ${config[`hook_${h}_uri`] ?? '(no uri)'}`).join(', ')}`
  : 'No Auth hooks are on in the old project.');
for (const hook of PAID_ONLY_HOOKS) {
  if (enabledHooks.includes(hook)) {
    console.log(`WARNING: ${hook} is ON in the old project but needs a paid plan here. Tell Claude before switching.`);
  }
  for (const key of Object.keys(body)) if (key.startsWith(`hook_${hook}_`)) delete body[key];
}
// Without its secret, CAPTCHA would reject every sign-in, so leave it off until the secret is entered.
if (body.security_captcha_enabled && !body.security_captcha_secret) {
  body.security_captcha_enabled = false;
  reenter.push('security_captcha_secret (then turn CAPTCHA back on)');
}

const put = await api(NEW_REF, { method: 'PATCH', body: JSON.stringify(body) });
if (!put.ok) throw new Error(`Writing new Auth settings failed: ${put.status} ${await put.text()}`);

console.log(`Copied ${Object.keys(body).length} Auth settings to ${NEW_REF}.`);
console.log(`Site URL: ${config.site_url}`);
if (reenter.length) {
  console.log('\nRe-enter these by hand in the NEW project (Authentication settings):');
  for (const k of reenter) console.log(`  - ${k}`);
} else {
  console.log('No secrets need re-entering.');
}
console.log('\nTell Claude the Auth settings are copied.');
