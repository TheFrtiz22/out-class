// OutClass region move, step 4: copy Auth settings (site URL, redirect URLs, email templates,
// SMTP host/sender, rate limits, MFA, password rules, CAPTCHA provider) to the new project.
// Run through copy-auth-config.sh. Uses the Supabase Management API with your personal access token.
// Read-only against the old project. Secrets are never copied (the API doesn't return them); they're listed for re-entry.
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
// A secret the API didn't return matters when its feature is configured (e.g. smtp_pass with smtp_host).
const featureInUse = (key) => {
  const prefix = key.slice(0, key.lastIndexOf('_'));
  return Object.entries(config).some(([k, v]) => k !== key && k.startsWith(prefix + '_') && !secretLike.test(k)
    && v !== null && v !== false && v !== '' && !/_(exp|interval|length|max|min)/.test(k));
};
for (const [key, value] of Object.entries(config)) {
  if ((value === null || value === undefined) && secretLike.test(key) && !/_(enabled|require\w*)$/.test(key) && featureInUse(key)) { reenter.push(key); continue; }
  if (value === null || value === undefined) continue;
  if (secretLike.test(key) && typeof value === 'string') {
    // The API returns secrets in a scrambled form, never the real value, so they are never copied.
    if (value !== '') reenter.push(key);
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
  const i = reenter.indexOf('security_captcha_secret');
  if (i >= 0) reenter.splice(i, 1);
  reenter.push('security_captcha_secret (then turn CAPTCHA back on)');
}

// Send only what differs from the new project's current settings. Settings already equal stay
// out, which also avoids the API's paired-field rules for features that are off on both sides.
const cur = await api(NEW_REF);
if (!cur.ok) throw new Error(`Reading new Auth settings failed: ${cur.status} ${await cur.text()}`);
const current = await cur.json();
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
for (const key of Object.keys(body)) if (same(body[key], current[key])) delete body[key];
const changed = Object.keys(body).sort();
console.log(`Settings that differ and will be copied (${changed.length}): ${changed.join(', ') || 'none'}`);
const reenterNote = () => {
  if (reenter.length) {
    console.log('\nRe-enter these by hand in the NEW project (Authentication settings):');
    for (const k of reenter) console.log(`  - ${k}`);
  } else {
    console.log('No secrets need re-entering.');
  }
};
if (!changed.length) { console.log('The new project already matches.'); reenterNote(); process.exit(0); }
const put = await api(NEW_REF, { method: 'PATCH', body: JSON.stringify(body) });
if (!put.ok) throw new Error(`Writing new Auth settings failed: ${put.status} ${await put.text()}`);

console.log(`Copied ${changed.length} Auth settings to ${NEW_REF}.`);
console.log(`Site URL: ${config.site_url}`);
reenterNote();
console.log('\nTell Claude the Auth settings are copied.');
