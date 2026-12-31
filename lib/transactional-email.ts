/** Dependency-free email design system. Body HTML must be built from escaped values. */
export const escapeEmailHtml = (value: string) => value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]!));

export function emailSiteOrigin(siteUrl: string) {
  const url = new URL(siteUrl);
  if (url.username || url.password || (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)))) throw new Error('Configure a secure OutClass site URL.');
  return url.origin;
}

// Existing public, immutable artwork. A mail proxy cannot solve the app's Vercel
// bot challenge. Keep email artwork on this public asset URL until a dedicated
// brand CDN is approved; this does not publish or upload any files.
export const emailArtworkRoot = 'https://raw.githubusercontent.com/TheFrtiz22/out-class/93502dde5e5d9155d5d8d6751cefddbb385c5da9/public';
// Email clients (notably Outlook) need a raster logo. Pin this versioned PNG
// instead of embedding an SVG or relying on site-hosted, bot-protected images.
// PNG render of brand/premium-board/02_primary_lockup.svg (sabre lockup), 914x282.
export const emailLogoUrl = 'https://raw.githubusercontent.com/TheFrtiz22/out-class/e5daecb0fa7aea1950c70868a8606755d2f2788f/public/brand/email/outclass-logo.png';
const bundledArtwork = new Set(['/outclass-logo-light.jpeg', '/logos/180-degrees-globe.png', '/logos/180-degrees.png', '/logos/enactus-wordmark.png', '/logos/enactus.png', '/logos/mii.webp', '/logos/vvf.webp']);
export function emailArtworkUrl(url: URL, siteOrigin: string) {
  return url.origin === siteOrigin && !url.search && !url.hash && bundledArtwork.has(url.pathname) ? emailArtworkRoot + url.pathname : url.href;
}

export const emailFonts = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
export function emailParagraph(text: string, small = false) {
  return `<p class="${small ? 'muted' : 'copy'}" style="margin:0 0 18px;color:${small ? '#596575' : '#33445a'};font-size:${small ? 13 : 16}px;line-height:${small ? 21 : 26}px">${escapeEmailHtml(text).replace(/\n/g, '<br>')}</p>`;
}

/** Both copies carry the same URL. VML is shown only by classic Outlook's Word engine. */
export function emailButton(label: string, href: string) {
  const url = escapeEmailHtml(href), text = escapeEmailHtml(label);
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:24px 0"><tr><td>
<!--[if mso]><v:roundrect xmlns:v="urn:schemas-microsoft-com:vml" xmlns:w="urn:schemas-microsoft-com:office:word" href="${url}" style="height:48px;v-text-anchor:middle;width:232px" arcsize="17%" stroke="f" fillcolor="#142d4e"><w:anchorlock/><v:fill type="solid" color="#142d4e"/><center style="color:#fff7ec;font-family:Arial,sans-serif;font-size:15px;font-weight:bold"><span style="mso-style-textfill-type:gradient;mso-style-textfill-fill-gradientfill-stoplist:'0 #FFF7EC 0 100000,100000 #FFF7EC 0 100000'">${text}</span></center></v:roundrect><![endif]-->
<!--[if !mso]><!--><a class="cta" href="${url}" style="display:inline-block;box-sizing:border-box;min-width:180px;max-width:100%;padding:14px 26px;border-radius:8px;background-color:#142d4e;color:#fff7ec;font-family:${emailFonts};font-size:15px;font-weight:600;line-height:20px;text-align:center;text-decoration:none">${text}</a><!--<![endif]-->
</td></tr></table>`;
}

export function emailFallback(href: string) {
  const url = escapeEmailHtml(href);
  return `<p class="muted" style="margin:0 0 6px;color:#596575;font-size:13px;line-height:20px">If the button doesn&#39;t work, copy this link into your browser:</p><p style="margin:0 0 22px;font-size:12px;line-height:20px;word-break:break-all;overflow-wrap:anywhere"><a class="text-link" href="${url}" style="color:#142d4e;text-decoration:underline;word-break:break-all;overflow-wrap:anywhere">${url}</a></p>`;
}

export function emailCode(code: string) {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 24px"><tr><td class="code-panel" bgcolor="#f5f0e7" style="padding:18px 22px;border-radius:10px;background-color:#f5f0e7">
<p class="muted" style="margin:0 0 4px;color:#596575;font-size:13px;line-height:20px">Your code</p>
<p class="otp ink" style="margin:0;color:#142d4e;font-family:Consolas,Menlo,'Courier New',monospace;font-size:36px;line-height:46px;font-weight:bold;letter-spacing:8px">${escapeEmailHtml(code)}</p>
</td></tr></table>`;
}

export function emailNotice(label: string, text: string) {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:24px 0"><tr><td class="notice" bgcolor="#f5f0e7" style="padding:16px 20px;border-radius:10px;background-color:#f5f0e7"><p class="ink" style="margin:0 0 6px;color:#142d4e;font-size:14px;line-height:22px;font-weight:600">${escapeEmailHtml(label)}</p><p class="copy" style="margin:0;color:#33445a;font-size:14px;line-height:22px">${escapeEmailHtml(text)}</p></td></tr></table>`;
}

/** One row per update, split by hairlines: who it is from, what happened, any details, and at most one link. */
export function emailUpdateList(items: { label: string; title: string; details?: string[]; link?: { label: string; href: string } }[]) {
  const rows = items.map(({ label, title, details = [], link }, index) => `<tr><td class="divider" style="padding:16px 0;${index ? 'border-top:1px solid #e8e2d6;' : ''}overflow-wrap:anywhere"><p class="muted" style="margin:0;color:#596575;font-size:13px;line-height:20px">${escapeEmailHtml(label)}</p><p class="ink" style="margin:2px 0 0;color:#142d4e;font-size:16px;line-height:24px;font-weight:600">${escapeEmailHtml(title)}</p>${details.map(line => `<p class="copy" style="margin:2px 0 0;color:#33445a;font-size:14px;line-height:22px">${escapeEmailHtml(line)}</p>`).join('')}${link ? `<p style="margin:6px 0 0;font-size:14px;line-height:22px"><a class="text-link" href="${escapeEmailHtml(link.href)}" style="color:#142d4e;font-weight:600;text-decoration:underline">${escapeEmailHtml(link.label)}</a></p>` : ''}</td></tr>`).join('');
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 4px">${rows}</table>`;
}

/** CAN-SPAM style business address for email footers, from OUTCLASS_POSTAL_ADDRESS. Unset: no line, one warning. */
let postalAddressWarned = false;
export function emailPostalAddress(): string | null {
  const value = process.env.OUTCLASS_POSTAL_ADDRESS?.trim().replace(/\s+/g, ' ').slice(0, 300) || null;
  if (!value && !postalAddressWarned) {
    postalAddressWarned = true;
    console.warn('OUTCLASS_POSTAL_ADDRESS is not set; email footers omit the mailing address.');
  }
  return value;
}
export const emailPreferencesPath = '/inbox?tab=preferences';
export const emailLegalName = 'OutClassPlatforms LLC';
// No email builder has the recipient's school today (UVA is the only school); callers pass schoolName once they do.
export const emailDefaultSchoolName = 'University of Virginia';
/** The independence line beside the school name in every footer (the public site's footer says the same). */
export const emailIndependenceNote = (schoolName = emailDefaultSchoolName) => `OutClass is independent and is not an official service of the ${schoolName.replace(/^the /i, '')}.`;

/** Plain-text counterpart of the HTML footer's compliance lines. */
export function emailTextFooter(siteUrl: string, options: { preferences?: boolean } = {}) {
  const origin = emailSiteOrigin(siteUrl), address = emailPostalAddress();
  return [options.preferences === false ? '' : `Email preferences: ${origin}${emailPreferencesPath}`, `${emailLegalName}${address ? `, ${address}` : ''}`, emailIndependenceNote()].filter(Boolean).join('\n');
}

const darkRules = [
  ['.email-bg', 'background-color:#101c2c!important'],
  ['.email-paper', 'background-color:#17263a!important'],
  ['.ink', 'color:#f5f0e7!important'],
  ['.copy', 'color:#d4dce7!important'],
  ['.muted', 'color:#b6c1cf!important'],
  ['.text-link', 'color:#d3e2f5!important'],
  ['.code-panel', 'background-color:#213248!important;border-color:#536275!important'],
  ['.notice', 'background-color:#213248!important'],
  ['.divider', 'border-color:#536275!important'],
  ['.email-paper', 'border-color:#2c3d55!important'],
  ['.cta', 'background-color:#f5f0e7!important;color:#142d4e!important'],
  ['.logo-plate', 'background-color:#f5f0e7!important;border-radius:10px!important'],
];

export function transactionalEmailHtml(input: { title: string; preview: string; body: string; siteUrl: string; footer: string; category?: string; variant?: 'code' | 'welcome' | 'security' | 'invitation'; headingHtml?: string; context?: string; schoolName?: string }) {
  // category and variant stay in the signature for callers; the calmer shell no longer prints an eyebrow or switches heading styles.
  // context names who the email is about (a club), above the heading.
  const origin = emailSiteOrigin(input.siteUrl), esc = escapeEmailHtml, address = emailPostalAddress();
  const serif = "Georgia,'Times New Roman',serif";
  const dark = darkRules.map(([selector, rules]) => `${selector}{${rules}}`).join('');
  const outlookDark = darkRules.map(([selector, rules]) => `[data-ogsc] ${selector},[data-ogsb] ${selector}{${rules}}`).join('');
  return `<!doctype html>
<html lang="en" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark"><title>${esc(input.title)}</title>
<!--[if mso]><xml><o:OfficeDocumentSettings><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml><style>body,table,td,p,a{font-family:Arial,sans-serif!important}table{border-collapse:collapse}h1{font-family:Georgia,serif!important}</style><![endif]-->
<style>
:root{color-scheme:light dark;supported-color-schemes:light dark}body,table,td,a{-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%}table{border-collapse:collapse;mso-table-lspace:0pt;mso-table-rspace:0pt}body{margin:0!important;padding:0!important}img{border:0;outline:none;text-decoration:none;-ms-interpolation-mode:bicubic}a:focus-visible{outline:3px solid #e85b19;outline-offset:3px}a[x-apple-data-detectors]{color:inherit!important;text-decoration:inherit!important}
@media only screen and (max-width:600px){.outer{padding:28px 12px!important}.inset{padding-left:24px!important;padding-right:24px!important}.main{padding-top:30px!important}.heading{font-size:28px!important;line-height:34px!important}.otp{font-size:30px!important;line-height:40px!important;letter-spacing:6px!important}.code-panel{padding:16px 18px!important}}
@media(prefers-color-scheme:dark){${dark}}
${outlookDark}
</style></head>
<body class="email-bg" style="margin:0;padding:0;background-color:#f5f0e7;color:#142d4e;font-family:${emailFonts};font-size:16px;line-height:26px">
<div aria-hidden="true" style="display:none;font-size:1px;line-height:1px;color:#f5f0e7;max-height:0;max-width:0;opacity:0;overflow:hidden;mso-hide:all">${esc(input.preview)}${'&zwnj;&nbsp;'.repeat(24)}</div>
<table role="presentation" class="email-bg" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f5f0e7" style="width:100%;background-color:#f5f0e7"><tr><td class="outer" align="center" style="padding:40px 16px">
<!--[if mso]><table role="presentation" width="560" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:560px;border-collapse:separate;border-spacing:0">
<tr><td align="center" style="padding:0 0 24px"><a class="logo-plate" href="${esc(origin)}/" style="display:inline-block;padding:4px 8px"><img src="${emailLogoUrl}" width="160" height="49" alt="OutClass" style="display:block;width:160px;height:49px;color:#142d4e;font-family:Georgia,serif;font-size:22px;font-weight:bold"></a></td></tr>
<tr><td class="email-paper" bgcolor="#ffffff" style="background-color:#ffffff;border:1px solid #e8e2d6;border-radius:16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
<tr><td class="inset main" style="padding:38px 40px 6px;overflow-wrap:anywhere;word-break:normal">
${input.context ? `<p class="muted" style="margin:0 0 6px;color:#596575;font-size:14px;line-height:22px;font-weight:600">${esc(input.context)}</p>
` : ''}<h1 class="heading ink" style="margin:0 0 16px;color:#142d4e;font-family:${serif};font-size:32px;line-height:38px;letter-spacing:-0.3px;font-weight:400;overflow-wrap:anywhere">${input.headingHtml || esc(input.title)}</h1>
${input.body}</td></tr>
<tr><td class="inset" style="padding:0 40px 34px"><p class="muted" style="margin:0;color:#596575;font-size:13px;line-height:20px">${esc(input.footer)}</p></td></tr>
</table></td></tr>
<tr><td class="inset footer" align="center" style="padding:28px 40px 0">
<p class="ink" style="margin:0;color:#142d4e;font-family:${serif};font-size:17px;line-height:24px">Find your people. Make your mark.</p>
<p class="muted" style="margin:10px 0 0;color:#596575;font-size:12px;line-height:19px"><a class="text-link" href="${esc(origin)}/" style="color:#596575;text-decoration:underline">out-class.net</a> &nbsp;&middot;&nbsp; ${esc(input.schoolName || emailDefaultSchoolName)} &nbsp;&middot;&nbsp; <a class="text-link" href="${esc(origin + emailPreferencesPath)}" style="color:#596575;text-decoration:underline;white-space:nowrap">Email preferences</a></p>
<p class="muted" style="margin:6px 0 0;color:#596575;font-size:11px;line-height:18px">${esc(emailLegalName)}${address ? `, ${esc(address)}` : ''}</p>
<p class="muted" style="margin:4px 0 0;color:#596575;font-size:11px;line-height:18px">${esc(emailIndependenceNote(input.schoolName))}</p>
</td></tr>
</table><!--[if mso]></td></tr></table><![endif]--></td></tr></table></body></html>`;
}
