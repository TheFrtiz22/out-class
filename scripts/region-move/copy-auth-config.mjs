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
