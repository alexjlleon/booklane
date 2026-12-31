'use strict';
// Custom forms: build any flow out of ordered steps.
//
// The step types the booking pages already had - questions, contact, a live date check, a
// calendar - plus a plain message. A form with a calendar step books a time; one without is a lead.
// Booklane takes no payments, so no step charges anything.
//
// Nothing here owns a calendar. A schedule step names a booking page and this module reads it, so
// there is still one place to change hours.
const db = require('../db');
const { HttpError } = require('../lib/router');
const { slugify, clampStr, int, deepMerge, isEmail, baseUrl } = require('../lib/util');
const FSTYLE = require('./form-style');

const STEP_TYPES = ['questions', 'contact', 'availability', 'schedule', 'message'];
// Step types from when forms could sell. A saved form that still has one simply loses it.
const RETIRED_STEP_TYPES = ['product', 'payment'];
const liveSteps = (steps) => (Array.isArray(steps) ? steps.filter((s) => !(s && RETIRED_STEP_TYPES.includes(s.type))) : []);
const Q_TYPES = ['text', 'textarea', 'number', 'date', 'select', 'choice', 'multi'];

const FORM_SETTINGS = {
  submit_cta: 'Submit',
  done_heading: 'Thank you',
  done_blurb: 'We have got this and will be in touch shortly.',
  redirect_url: '',
  // Who hears about a submission. `notify` is the master switch. A blank email list means the
  // company's team emails; phones get a text from the company's own number.
  notify: true,
  notify_emails: [],
  notify_phones: [],
  // A sales form's submissions go to the company's CRM as leads. Off for forms existing customers fill in.
  crm_lead: true,
};

/**
 * Clean the "who gets notified" lists on a form. A bad address or number is refused by name rather
 * than dropped, so nobody believes they are on a list they were never saved to.
 */
function sanitizeNotify(settings) {
  const sms = require('../lib/sms');
  const list = (v) => (Array.isArray(v) ? v : String(v || '').split(/[\n,;]+/)).map((x) => String(x).trim()).filter(Boolean);
  if (settings.notify_emails !== undefined) {
    const out = [];
    for (const raw of list(settings.notify_emails)) {
      const e = raw.toLowerCase();
      if (!isEmail(e)) throw new HttpError(422, `"${clampStr(raw, 80)}" is not an email address`, { 'settings.notify_emails': 'Check this address' });
      if (!out.includes(e)) out.push(e);
    }
    if (out.length > 20) throw new HttpError(422, 'A form can email at most 20 people', { 'settings.notify_emails': 'Too many' });
    settings.notify_emails = out;
  }
  if (settings.notify_phones !== undefined) {
    const out = [];
    for (const raw of list(settings.notify_phones)) {
      const n = sms.normalizeNumber(raw);
      if (!n) throw new HttpError(422, `"${clampStr(raw, 40)}" is not a mobile number we can text`, { 'settings.notify_phones': 'Check this number' });
      if (!out.includes(n)) out.push(n);
    }
    if (out.length > 10) throw new HttpError(422, 'A form can text at most 10 numbers', { 'settings.notify_phones': 'Too many' });
    settings.notify_phones = out;
  }
  return settings;
}

const formSettings = (f) => deepMerge(FORM_SETTINGS, (typeof f.settings === 'string' ? db.json(f.settings, {}) : f.settings) || {});

function hydrate(f) {
  if (!f) return f;
  const parse = (v, fallback) => (typeof v === 'string' ? db.json(v, fallback) : (v ?? fallback));
  f.steps = liveSteps(parse(f.steps, []));
  f.settings = parse(f.settings, {});
  f.copy = formSettings(f);
  f.style = FSTYLE.sanitizeStyle(f.settings.style);
  return f;
}

/** The finished look of a form: its saved style, gaps filled from its layout. */
const styleOf = (f) => FSTYLE.sanitizeStyle(((typeof f.settings === 'string' ? db.json(f.settings, {}) : f.settings) || {}).style);

// Per-choice pictures and notes are keyed by the choice's own text, so reordering or editing the
// list of choices never puts the wrong photo on the wrong answer.
function choiceMap(m, options, max) {
  const out = {};
  if (!m || typeof m !== 'object') return out;
  for (const o of options) {
    const v = m[o];
    if (v === undefined || v === null || v === '') continue;
    const clean = max ? clampStr(String(v), max) : FSTYLE.cleanUrl(v);
    if (clean) out[o] = clean;
  }
  return out;
}

/**
 * Clean a step list coming from the builder. Anything unrecognised becomes a questions step rather
 * than being dropped, so a typo in the editor never silently loses someone's work.
 */
function sanitizeSteps(steps, business) {
  if (!Array.isArray(steps)) throw new HttpError(422, 'Steps must be a list', { steps: 'Expected a list' });
  const out = liveSteps(steps).slice(0, 20).map((s, i) => {
    const type = STEP_TYPES.includes(s.type) ? s.type : 'questions';
    const step = {
      key: slugify(s.key || s.title || `step-${i + 1}`) || `step-${i + 1}`,
      type,
      title: clampStr(s.title || '', 160),
      subtitle: clampStr(s.subtitle || '', 300),
    };
    // A picture at the top of this one step. Optional on every layout.
    const img = FSTYLE.cleanUrl(s.image);
    if (img) step.image = img;
    if (type === 'message') step.body = clampStr(s.body || '', 2000);
    if (type === 'contact') {
      const f = s.fields || {};
      const mode = (v, def) => (['required', 'optional', 'hidden'].includes(v) ? v : def);
      step.fields = {
        first_name: mode(f.first_name, 'required'), last_name: mode(f.last_name, 'optional'),
        email: mode(f.email, 'required'), phone: mode(f.phone, 'optional'), sms_consent: mode(f.sms_consent, 'hidden'),
      };
      // However short the form, it has to leave some way to reach the person.
      if (step.fields.email === 'hidden' && step.fields.phone === 'hidden') step.fields.phone = 'required';
    }
    if (type === 'availability') {
      step.date_question_id = (slugify(s.date_question_id || 'event_date') || 'event_date').replace(/-/g, '_');
      step.available_text = clampStr(s.available_text || '', 300);
      step.unavailable_text = clampStr(s.unavailable_text || '', 300);
    }
    if (type === 'schedule') {
      step.event_type_id = int(s.event_type_id, 0) || null;
      if (business && step.event_type_id && !db.get('SELECT 1 FROM event_types WHERE id = ? AND business_id = ?', step.event_type_id, business.id)) step.event_type_id = null;
    }
    if (type === 'questions') {
      step.questions = (Array.isArray(s.questions) ? s.questions : []).slice(0, 20).map((q, j) => {
        const type = Q_TYPES.includes(q.type) ? q.type : 'text';
        const options = Array.isArray(q.options) ? q.options.map((o) => clampStr(String(o), 140)).filter(Boolean).slice(0, 40) : [];
        const out = {
          id: (slugify(q.id || q.label || `q${j + 1}`) || `q${j + 1}`).replace(/-/g, '_'),
          label: clampStr(q.label || 'Question', 200),
          type,
          options,
          required: !!q.required,
          placeholder: clampStr(q.placeholder || '', 140),
          // '' means "as the form's style says". Kept for old forms that only knew cards and list.
          display: ['cards', 'list', 'images', 'pills', 'dropdown'].includes(q.display) ? q.display : '',
          help: clampStr(q.help || '', 300),
          width: q.width === 'half' ? 'half' : 'full',
        };
        if (type === 'date') {
          out.date_display = FSTYLE.DATE_DISPLAYS.includes(q.date_display) ? q.date_display : '';
          out.allow_past = !!q.allow_past;
        }
        if (type === 'number') {
          const n = (v) => (v === '' || v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Number(v));
          out.min = n(q.min); out.max = n(q.max);
          out.number_display = ['input', 'stepper', 'slider'].includes(q.number_display) ? q.number_display : 'input';
          out.suffix = clampStr(q.suffix || '', 30);
        }
        if (['choice', 'multi', 'select'].includes(type)) {
          out.option_images = choiceMap(q.option_images, options);
          out.option_notes = choiceMap(q.option_notes, options, 160);
        }
        return out;
      });
    }
    return step;
  });

  const keys = new Set();
  for (const s of out) { let k = s.key; let n = 2; while (keys.has(k)) k = `${s.key}-${n++}`; s.key = k; keys.add(k); }

  if (out.filter((s) => s.type === 'availability').length > 1) throw new HttpError(422, 'Only one date check per form', { steps: 'Two date checks' });
  if (out.filter((s) => s.type === 'schedule').length > 1) throw new HttpError(422, 'Only one calendar per form', { steps: 'Two calendars' });
  // Anything that books a time needs to know who the person is.
  if (out.some((s) => s.type === 'schedule') && !out.some((s) => s.type === 'contact')) {
    throw new HttpError(422, 'A form that books a time needs a contact step', { steps: 'Missing contact step' });
  }
  return out;
}

/** What this form does when it is finished, worked out from its steps. */
function shapeOf(steps) {
  const schedules = steps.some((s) => s.type === 'schedule');
  return { schedules, lead_only: !schedules };
}

const listAll = (business) => db.all('SELECT * FROM forms WHERE business_id = ? ORDER BY sort, id', business.id).map(hydrate);

function byId(business, id) {
  const f = db.get('SELECT * FROM forms WHERE id = ? AND business_id = ?', int(id), business.id);
  if (!f) throw new HttpError(404, 'Not found');
  return hydrate(f);
}

function bySlug(business, slug) {
  const f = db.get('SELECT * FROM forms WHERE business_id = ? AND slug = ?', business.id, String(slug || ''));
  if (!f) throw new HttpError(404, 'Not found');
  if (!f.active) throw new HttpError(404, 'This form is not available right now.');
  return hydrate(f);
}

// The visitor's browser gets the wording only. Who is notified (staff addresses and mobile numbers)
// never leaves the server.
function publicCopy(f) {
  const { notify, notify_emails, notify_phones, crm_lead, ...copy } = f.copy || formSettings(f);
  return copy;
}

/** What the browser gets: the steps, plus enough about any referenced booking page to render. */
function publicForm(business, form) {
  const f = hydrate(form);
  const steps = f.steps.map((s) => {
    const out = Object.assign({}, s);
    if (s.type === 'schedule' && s.event_type_id) {
      const et = db.get('SELECT slug, name, duration_min, max_days_ahead FROM event_types WHERE id = ? AND active = 1', s.event_type_id);
      out.event = et ? { slug: et.slug, name: et.name, duration_min: et.duration_min, max_days_ahead: et.max_days_ahead } : null;
      delete out.event_type_id;
    }
    return out;
  });
  return {
    slug: f.slug, name: f.name, description: f.description || '',
    steps, copy: publicCopy(f), shape: shapeOf(f.steps), style: f.style,
  };
}

/** Check the answers a submission carries against the steps that asked for them. */
function validateAnswers(steps, body) {
  const errs = {};
  const answers = (body && typeof body.answers === 'object' && body.answers) || {};
  const contact = (body && body.contact) || {};
  for (const s of steps) {
    if (s.type === 'questions') {
      for (const q of s.questions || []) {
        if (!q.required) continue;
        const v = answers[q.id];
        const empty = v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length);
        if (empty) errs[`answers.${q.id}`] = 'Required';
      }
      for (const q of s.questions || []) {
        if (q.type !== 'number') continue;
        const v = answers[q.id];
        if (v === undefined || v === null || v === '') continue;
        const n = Number(v);
        if (!Number.isFinite(n)) errs[`answers.${q.id}`] = 'Enter a number';
        else if (q.min !== null && q.min !== undefined && n < q.min) errs[`answers.${q.id}`] = `At least ${q.min}`;
        else if (q.max !== null && q.max !== undefined && n > q.max) errs[`answers.${q.id}`] = `At most ${q.max}`;
      }
    }
    if (s.type === 'contact') {
      const f = s.fields || {};
      if (f.first_name === 'required' && !String(contact.first_name || '').trim()) errs['contact.first_name'] = 'Required';
      if (f.last_name === 'required' && !String(contact.last_name || '').trim()) errs['contact.last_name'] = 'Required';
      if (f.email !== 'hidden' && (f.email === 'required' || String(contact.email || '').trim())) {
        if (!isEmail(String(contact.email || '').trim())) errs['contact.email'] = 'Enter a valid email';
      }
      if (f.phone === 'required' && String(contact.phone || '').replace(/\D/g, '').length < 7) errs['contact.phone'] = 'Enter a valid phone number';
    }
  }
  if (Object.keys(errs).length) throw new HttpError(422, 'Please fix the highlighted fields', errs);
  return { answers, contact };
}

// ---------- submitting ----------

/**
 * Finish a form. What happens depends on the steps it has:
 *   nothing to book        -> record the lead and say thank you
 *   a calendar             -> create the booking
 *
 * Contact details and answers are validated against the steps that asked for them, so a form that
 * never asked for a phone number is not rejected for missing one.
 */
async function submit(business, form, body = {}) {
  const f = hydrate(form);
  const { answers, contact } = validateAnswers(f.steps, body);
  const shape = shapeOf(f.steps);
  const L = require('./leads');
  const B = require('./business');

  let lead = body.lead_token ? L.byToken(body.lead_token) : null;
  if (lead && lead.business_id !== business.id) lead = null;
  if (!lead) lead = L.createLead(business, { source: 'form', meta: { form: f.slug } });
  db.run('UPDATE leads SET form_id = ? WHERE id = ?', f.id, lead.id);
  L.updateLead(lead, { contact, answers: Object.assign({ form: f.name }, answers) });

  db.run('UPDATE forms SET submissions = submissions + 1 WHERE id = ?', f.id);

  if (shape.schedules) {
    const step = f.steps.find((s) => s.type === 'schedule');
    const row = db.get('SELECT * FROM event_types WHERE id = ? AND business_id = ? AND active = 1', step.event_type_id, business.id);
    if (!row) throw new HttpError(409, 'That calendar is not available any more.');
    const BK = require('./bookings');
    const booking = await BK.createBooking({
      business,
      et: BK.hydrateEt(row),
      startIso: String(body.start || ''),
      tz: body.timezone,
      contact,
      answers: Object.assign({ form: f.name }, answers),
      lead,
      countSteps: f.steps,
      crmLead: f.copy.crm_lead !== false,
    });
    B.logActivity(business.id, lead.id, 'form', `Booked through ${f.name}`, { form_id: f.id, booking_id: booking.id });
    // The booking sends its own emails to the host. People named on this form hear about it too.
    try { await notifyTeam(business, f, lead, contact, answers, booking); } catch (e) { console.error('[form notify] failed for', business.slug, f.slug, e.message); }
    return { kind: 'booked', redirect: `/booking/${booking.token}` };
  }

  // Nothing to book: the lead is the whole point.
  L.setStatus(lead, 'new', { complete: true });
  B.logActivity(business.id, lead.id, 'form', `Submitted ${f.name}`, { form_id: f.id });
  // A failure here must not cost the customer their thank-you, but it must not be silent either:
  // this email is how the team learns a lead exists.
  try { await notifyTeam(business, f, lead, contact, answers); } catch (e) { console.error('[form notify] failed for', business.slug, f.slug, e.message); }
  if (f.copy.crm_lead !== false) require('./crm-leads').queue(business, lead, { kind: 'form', sourceName: f.name });
  return { kind: 'done', copy: publicCopy(f), redirect: f.copy.redirect_url || '' };
}

/** Who a submission of this form is sent to. A form's own lists win; blank email falls back to the team. */
function recipientsOf(business, form, { booked = false } = {}) {
  const B = require('./business');
  const copy = form.copy || formSettings(form);
  const own = (copy.notify_emails || []).filter(Boolean);
  // A form that books already emails the host through the booking. Only people named on the form
  // get this second email, so nobody starts hearing about every booking twice.
  const emails = own.length ? own : (booked ? [] : B.teamEmails(business));
  return { emails, phones: (copy.notify_phones || []).filter(Boolean), own_emails: own.length > 0 };
}

async function notifyTeam(business, form, lead, contact, answers, booking) {
  if (!form.copy.notify) return { emails: [], texts: [] };
  const { sendEmail, layout, rows } = require('../lib/email');
  const B = require('./business');
  const { emails, phones } = recipientsOf(business, form, { booked: !!booking });
  const who = [contact.first_name, contact.last_name].filter(Boolean).join(' ');
  const when = booking ? require('../lib/time').formatDateTime(Date.parse(booking.start_utc), business.timezone) : '';
  const result = { emails: [], texts: [] };

  if (emails.length) {
    const host = booking && booking.host_user_id ? db.get('SELECT name FROM users WHERE id = ?', booking.host_user_id) : null;
    const pairs = [['Form', form.name], ['Name', who], ['Email', contact.email], ['Phone', contact.phone]]
      .concat(booking ? [['Booked for', when], ['With', host ? host.name : '']] : [])
      .concat(Object.entries(answers).map(([k, v]) => [k.replace(/_/g, ' '), Array.isArray(v) ? v.join(', ') : String(v)]));
    // One failure (a bad address, the provider down) must not stop the texts below.
    try {
      await sendEmail({
        businessId: business.id,
        to: emails,
        subject: `${form.name}: ${who || 'new submission'}${booking ? ' (booked)' : ''}`,
        html: layout(business, { heading: `New ${form.name} submission`, body: rows(pairs), cta: { label: 'Open the lead', url: B.linkFor(business, `/app#/leads/${lead.token}`) } }),
        kind: 'form_notify',
      });
      result.emails = emails;
    } catch (e) { console.error('[form notify] email failed for', business.slug, form.slug, e.message); }
  }

  if (phones.length) result.texts = await textTeam(business, form, lead, contact, phones, when);
  return result;
}

/**
 * Text the numbers on a form. Always from this company's own Twilio account (lib/sms reads nothing
 * else), never to a number that has texted STOP to this company, and a failure on one number never
 * stops the next or the customer's thank-you.
 */
async function textTeam(business, form, lead, contact, phones, when) {
  const sms = require('../lib/sms');
  const B = require('./business');
  const MSG = require('./messaging');
  const out = [];
  const log = (to, status, extra = {}) => db.run('INSERT INTO sms_log (business_id, direction, to_addr, from_addr, body, status, provider_sid, segments, error, kind) VALUES (?,?,?,?,?,?,?,?,?,?)',
    business.id, 'out', to, extra.from || null, extra.body || '', status, extra.sid || null, extra.segments || null, extra.error || null, 'form_notify');
  if (!B.canText(business) || !sms.configured(business.id)) {
    console.error('[form notify] texts skipped for', business.slug, form.slug, '- texting is not set up for this company');
    B.logActivity(business.id, lead.id, 'sms', `Could not text the team about ${form.name}: texting is not set up for this company`);
    return phones.map((to) => ({ to, status: 'skipped', reason: 'texting is not set up' }));
  }
  const who = [contact.first_name, contact.last_name].filter(Boolean).join(' ') || 'Someone';
  const reach = [contact.phone, contact.email].filter(Boolean).join(', ');
  const body = clampStr(`${business.name}: ${who} ${when ? `booked through ${form.name} for ${when}` : `sent ${form.name}`}.${reach ? ` ${reach}.` : ''} ${B.linkFor(business, `/app#/leads/${lead.token}`)}`, 480);
  for (const to of phones) {
    if (MSG.isOptedOut(business.id, to)) { out.push({ to, status: 'skipped', reason: 'this number replied STOP' }); continue; }
    try {
      const r = await sms.sendSms({ businessId: business.id, to, body });
      log(to, r.status || 'sent', { from: r.from || sms.sender(business.id), body, sid: r.sid, segments: r.segments });
      out.push({ to, status: 'sent' });
    } catch (e) {
      log(to, 'failed', { body, error: clampStr(e.message, 300) });
      console.error('[form notify] text failed for', business.slug, form.slug, to, e.message);
      out.push({ to, status: 'failed', reason: e.message });
    }
  }
  const sent = out.filter((x) => x.status === 'sent').length;
  if (sent) B.logActivity(business.id, lead.id, 'sms', `Texted ${sent} team ${sent === 1 ? 'number' : 'numbers'} about ${form.name}`);
  return out;
}

// ---------- ready-made shapes ----------
//
// Starting points, not fixed flows: each one is written into the forms table and is then yours to
// edit. They wire themselves to whatever this business already has - a real booking page for the
// call - and say so plainly when a piece is missing, rather than
// producing a form that looks finished and cannot work.

const TEMPLATES = {
  'short-cta': {
    name: 'Quick enquiry',
    description: 'Two questions and a name. For a small button on the website.',
    build: () => ({
      steps: [
        { type: 'questions', title: 'What can we help with?', questions: [
          { id: 'interest', label: 'I am interested in', type: 'choice', display: 'cards', required: true,
            options: ['Photography', 'Videography', 'DJ and MC', 'Photo booth', 'Something else'] },
          { id: 'event_date', label: 'Event date, if you have one', type: 'date', required: false },
        ] },
        { type: 'contact', title: 'Where can we reach you?', subtitle: 'Name and email is plenty.',
          fields: { first_name: 'required', last_name: 'hidden', email: 'required', phone: 'optional', sms_consent: 'hidden' } },
      ],
      settings: { done_heading: 'Thanks, that is with us', done_blurb: 'We will come back to you shortly.' },
    }),
  },
  'sales-calendar': {
    name: 'Sales call booking',
    description: 'Date check, then a time with the sales team. For intentional visitors.',
    build: (b) => {
      const et = firstEventType(b);
      return {
        steps: [
          { type: 'questions', title: "What's your wedding date?", subtitle: 'We will check it against our calendar right now.',
            questions: [{ id: 'event_date', label: 'Event date', type: 'date', required: true }] },
          { type: 'questions', title: 'Tell us a little about the day', questions: [
            { id: 'venue', label: 'Venue or city', type: 'text', required: false, placeholder: 'e.g. The Grand Ballroom, Houston' },
            { id: 'services', label: 'What are you looking for?', type: 'multi', display: 'cards', required: false,
              options: ['Photography', 'Videography', 'DJ and MC', 'Photo booth', 'Lighting', 'Coordination'] },
            { id: 'guests', label: 'Roughly how many guests?', type: 'choice', required: false, options: ['Under 50', '50 to 100', '100 to 200', '200+'] },
          ] },
          { type: 'contact', title: 'Where can we reach you?', fields: { first_name: 'required', last_name: 'optional', email: 'required', phone: 'required', sms_consent: 'optional' } },
          { type: 'availability', title: 'Checking your date…', date_question_id: 'event_date' },
          { type: 'schedule', title: 'Pick a time for your call', subtitle: 'Fifteen minutes, no pressure.', event_type_id: et ? et.id : null },
        ],
        warnings: et ? [] : ['No booking page exists yet, so the calendar step has nothing to schedule against. Pick one on the calendar step.'],
      };
    },
  },
  'engagement-booking': {
    name: 'Engagement session booking',
    description: 'They pick a city and a time for their engagement session.',
    build: (b) => {
      const et = eventTypeBySlug(b, 'engagement-session') || firstEventType(b);
      return {
        steps: [
          { type: 'questions', title: 'Which city are you in?', subtitle: 'So we show you the right calendar.',
            questions: [{ id: 'city', label: 'City', type: 'choice', display: 'cards', required: true, options: marketNames(b) }] },
          { type: 'questions', title: 'Your booking number', subtitle: 'It is on your contract and your confirmation email.',
            questions: [{ id: 'booking_number', label: 'Booking number', type: 'text', required: false, placeholder: 'e.g. WU-10432' }] },
          { type: 'contact', title: 'Who are we photographing?', fields: { first_name: 'required', last_name: 'optional', email: 'required', phone: 'required', sms_consent: 'optional' } },
          { type: 'schedule', title: 'Pick your time', event_type_id: et ? et.id : null },
        ],
        warnings: et ? [] : ['No booking page exists yet for the calendar step.'],
      };
    },
  },
};

const firstEventType = (b) => db.get("SELECT * FROM event_types WHERE business_id = ? AND active = 1 AND kind = 'call' AND owner_user_id IS NULL AND vendor_id IS NULL ORDER BY sort, id LIMIT 1", b.id)
  || db.get('SELECT * FROM event_types WHERE business_id = ? AND active = 1 AND vendor_id IS NULL ORDER BY sort, id LIMIT 1', b.id);
const eventTypeBySlug = (b, slug) => db.get('SELECT * FROM event_types WHERE business_id = ? AND slug = ? AND active = 1', b.id, slug);
function marketNames(b) {
  const rows = db.all("SELECT name FROM calendar_profiles WHERE business_id = ? AND kind = 'market' AND active = 1 ORDER BY sort, id", b.id);
  return rows.length ? rows.map((r) => r.name) : ['Houston', 'Austin', 'San Antonio', 'Dallas / Fort Worth', 'Phoenix'];
}

const templateList = () => Object.entries(TEMPLATES).map(([id, t]) => ({ id, name: t.name, description: t.description }));

function buildTemplate(business, id) {
  const t = TEMPLATES[id];
  if (!t) throw new HttpError(404, 'No such template');
  const built = t.build(business) || {};
  return {
    name: t.name, slug: id, description: t.description,
    steps: built.steps || [], settings: built.settings || {}, warnings: built.warnings || [],
  };
}

module.exports = {
  STEP_TYPES, RETIRED_STEP_TYPES, Q_TYPES, FORM_SETTINGS, hydrate, sanitizeSteps, shapeOf,
  listAll, byId, bySlug, publicForm, validateAnswers, formSettings, submit, styleOf, sanitizeNotify, recipientsOf, notifyTeam,
  templateList, buildTemplate, TEMPLATES,
};
