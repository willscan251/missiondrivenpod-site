// POST /api/contact
//
// Every form on this site posts here. It checks the Cloudflare Turnstile
// token, drops obvious bots, emails the message through Resend, and sends
// the visitor to the form's thank-you page.
//
// Which inbox a form lands in is not in this file. Each form names itself
// with a hidden "form" field, and the Pages environment variable
// FORM_ROUTES maps that name to an address, so changing where a form goes
// never needs a deploy:
//
//   FORM_ROUTES      {"contact":"someone@example.com","resource-request":"..."}
//   RESEND_API_KEY   the "Website Forms" sending key from Resend
//   TURNSTILE_SECRET secret for the Turnstile widget on this site
//   FORM_FROM        optional, defaults to "<site> Website <forms@scanland.org>"

// The forms this site has. A form not listed here is refused.
const SITE_NAME = "Mission-Driven Momentum";
const FORMS = {
  "contact": {
    "label": "Mission-Driven Momentum contact form",
    "redirect": "/thanks"
  }
};

const RESERVED = new Set(['form', 'cf-turnstile-response', 'company_website']);
// Bot traps. Formspree-style templates call theirs _gotcha.
const TRAPS = ['company_website', '_gotcha'];
const MAX_FIELD = 5000;

export async function onRequestPost({ request, env }) {
  // A form posted by JavaScript (Accept: application/json) gets JSON back in
  // the shape Formspree used, so a script written for Formspree keeps working.
  // A plain form post gets a redirect to the thank-you page.
  const wantsJson = (request.headers.get('Accept') || '').includes('application/json');
  const page = (status, message) => wantsJson ? json(status, { ok: false, errors: [{ message }] }) : htmlPage(status, message);
  const done = (redirect) => wantsJson ? json(200, { ok: true, next: redirect }) : Response.redirect(new URL(redirect, request.url), 303);

  let data;
  try {
    data = await request.formData();
  } catch {
    return page(400, 'That submission could not be read.');
  }

  const key = String(data.get('form') || '');
  const form = FORMS[key];
  if (!form) return page(400, 'That form is not recognised.');

  // A field people never see. Anything filled in here was filled in by a bot,
  // so pretend it worked and send nothing.
  if (TRAPS.some((t) => String(data.get(t) || '').trim())) return done(form.redirect);

  const human = await turnstileOk(env.TURNSTILE_SECRET, data.get('cf-turnstile-response'), request);
  if (!human) {
    return page(403, 'The spam check did not pass. Please go back, wait for the check to finish, and send it again.');
  }

  const fields = [];
  for (const name of new Set(data.keys())) {
    if (RESERVED.has(name) || name.startsWith('_')) continue;
    const value = data.getAll(name).map((v) => String(v).slice(0, MAX_FIELD)).join(', ').trim();
    if (value) fields.push([name, value]);
  }

  const email = (fields.find(([n]) => n.toLowerCase() === 'email') || [])[1] || '';
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return page(400, 'That email address does not look right. Please go back and check it.');
  }

  let routes = {};
  try { routes = JSON.parse(env.FORM_ROUTES || '{}'); } catch { /* reported below */ }
  const to = routes[key];
  if (!to || !env.RESEND_API_KEY) {
    return page(500, 'This form is not set up to send yet. Please email us directly.');
  }

  const subjectField = String(data.get('_subject') || '').trim() || (fields.find(([n]) => n.toLowerCase() === 'subject') || [])[1];
  const subject = `${form.label}${subjectField ? `: ${subjectField}` : ''}`.slice(0, 200);

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: env.FORM_FROM || `${SITE_NAME} Website <forms@scanland.org>`,
      to: String(to).split(',').map((s) => s.trim()).filter(Boolean),
      reply_to: email || undefined,
      subject,
      text: fields.map(([n, v]) => `${n}: ${v}`).join('\n\n'),
      html: renderHtml(form.label, fields),
    }),
  });

  if (!res.ok) {
    console.error('Resend refused the message', res.status, await res.text().catch(() => ''));
    return page(502, 'Your message did not go through. Please try again in a minute, or email us directly.');
  }

  return done(form.redirect);
}

function json(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

async function turnstileOk(secret, token, request) {
  if (!secret || !token) return false;
  const body = new FormData();
  body.append('secret', secret);
  body.append('response', String(token));
  const ip = request.headers.get('CF-Connecting-IP');
  if (ip) body.append('remoteip', ip);
  try {
    const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body });
    const out = await r.json();
    return out.success === true;
  } catch {
    return false;
  }
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function renderHtml(label, fields) {
  const rows = fields.map(([n, v]) =>
    `<tr><td style="padding:6px 12px 6px 0;vertical-align:top;color:#555;white-space:nowrap"><b>${esc(n)}</b></td>` +
    `<td style="padding:6px 0;white-space:pre-wrap">${esc(v)}</td></tr>`).join('');
  return `<div style="font-family:Arial,sans-serif;font-size:14px"><p><b>${esc(label)}</b></p><table>${rows}</table></div>`;
}

function htmlPage(status, message) {
  return new Response(
    `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta name="robots" content="noindex"><title>${esc(SITE_NAME)}</title></head>` +
    `<body style="font-family:Arial,sans-serif;max-width:560px;margin:15vh auto;padding:0 1rem;text-align:center">` +
    `<p>${esc(message)}</p><p><a href="javascript:history.back()">Go back</a></p></body></html>`,
    { status, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}
