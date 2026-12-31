'use strict';
const db = require('../db');
const T = require('../lib/time');
const { HttpError } = require('../lib/router');
const { rateLimit } = require('../lib/security');
const { baseUrl, bool } = require('../lib/util');
const { buildIcs, googleCalendarLink } = require('../lib/ics');
const { page, APP_NAME } = require('../views');
const B = require('../services/business');
const ORG = require('../services/org');
const PLACES = require('../services/places');
const L = require('../services/leads');
const S = require('../services/scheduling');
const Q = require('../services/quotes');
const BK = require('../services/bookings');
const SESS = require('../services/sessions');
const VENDORS = require('../services/vendors');
const FORMS = require('../services/forms');
const FSTYLE = require('../services/form-style');
const UP = require('../services/uploads');
const fs = require('fs');
const MSG = require('../services/messaging');
const CRM = require('../services/crm-sync');
const sms = require('../lib/sms');
const { LOCATION_TYPES } = require('../defaults');

const writeLimit = rateLimit({ windowMs: 60000, max: 90 });
const createLimit = rateLimit({ windowMs: 10 * 60000, max: 40 });
const bookLimit = rateLimit({ windowMs: 10 * 60000, max: 15 });

function getBusiness(slug) {
  const b = B.bySlug(slug);
  if (!b) throw new HttpError(404, 'Business not found');
  if (!B.isLive(b)) throw new HttpError(404, 'This page is not available yet');
  return b;
}
function getEventType(business, slug) {
  const et = BK.hydrateEt(db.get('SELECT * FROM event_types WHERE business_id = ? AND slug = ? AND active = 1', business.id, slug));
  if (!et) throw new HttpError(404, 'This booking page is not available');
  return et;
}
const publicBusiness = (b) => ({ id: b.id, slug: b.slug, name: b.name, logo_url: b.logo_url, brand_color: b.brand_color, timezone: b.timezone, phone: b.phone, email: b.email, website: b.website, settings: B.publicSettings(b) });
function publicEventType(et, teamsById) {
  const hosts = S.hostsFor(et.id).map((h) => ({ name: h.name }));
  // The list passes a lookup it built once; a single page has no list to share, so it reads its own.
  const team = !et.team_id ? null
    : teamsById ? teamsById.get(Number(et.team_id))
      : db.get('SELECT id, name, color FROM teams WHERE id = ? AND active = 1', et.team_id) || null;
  const places = PLACES.placesFor(et);
  return { id: et.id, slug: et.slug, name: et.name, description: et.description, duration_min: et.duration_min, location_type: places[0].type,
    // What the page offers. One of these is the normal case and the chooser stays hidden; the
    // labels still come from here, so a renamed single option reads the way the business wrote it.
    places: places.map(PLACES.publicPlace),
    location_label: places[0].label, location_value: places[0].type === 'in_person' ? places[0].value : null,
    max_days_ahead: et.max_days_ahead, color: et.color, steps: et.steps, hosts, settings: { ...et.settings, always_invite: undefined },
    style: FSTYLE.bookingStyle(et.settings),
    booking_type_id: et.booking_type_id || null,
    // The team is shown on the card, so the customer can see who runs this without it deciding how
    // the page is laid out. An inactive team is simply not named, rather than named and misleading.
    team: team ? { id: team.id, name: team.name, color: team.color } : null };
}
/** The booking page an option routes to, if it is still live and still an ordinary booking page. */
function routeTarget(b, id, fromId) {
  if (!id || Number(id) === Number(fromId)) return null;
  const row = db.get("SELECT * FROM event_types WHERE id = ? AND business_id = ? AND active = 1 AND kind != 'session'", id, b.id);
  return row ? BK.hydrateEt(row) : null;
}

/**
 * Where an answer sends this booking. The first question (in step order) whose chosen option has a
 * route wins, so "I'm a client" picked alongside "Photography" still goes to the planning team.
 * Worked out on the server from the answers, never taken from the browser.
 */
function routedEventType(b, et, answers = {}) {
  for (const step of et.steps || []) {
    for (const q of step.questions || []) {
      const routes = q.routes || {};
      const picked = [].concat(answers[q.id] ?? []).map(String);
      for (const option of picked) {
        const target = routeTarget(b, routes[option], et.id);
        if (target) return target;
      }
    }
  }
  return null;
}

/** What the page needs to switch calendars: the target's slug and shape, per routed option. */
function stepsWithRoutes(b, et) {
  return (et.steps || []).map((step) => (step.questions ? Object.assign({}, step, {
    questions: step.questions.map((q) => {
      const out = {};
      for (const [option, id] of Object.entries(q.routes || {})) {
        const t = routeTarget(b, id, et.id);
        if (t) out[option] = { slug: t.slug, name: t.name, duration_min: t.duration_min, max_days_ahead: t.max_days_ahead };
      }
      return Object.assign({}, q, { routes: out });
    }),
  }) : step));
}

// Company pages only. Someone's own page (owner_user_id) is reached by its link, which they hand
// out themselves; it is not advertised on the company's list of pages.
const activeEventTypes = (b) => db.all('SELECT * FROM event_types WHERE business_id = ? AND active = 1 AND owner_user_id IS NULL AND vendor_id IS NULL ORDER BY sort, id', b.id).map(BK.hydrateEt);
/**
 * What the public page needs: the pages themselves, and the same pages gathered under their type
 * headings in the order the admin put them in.
 *
 * Both, not one: eventTypes stays a flat list so anything already reading it keeps working, and a
 * page with no type still appears there and in a final group of its own. A booking page that takes
 * bookings must never vanish from the list for want of a label.
 */
function publicBookingPages(b) {
  const teamsById = new Map(ORG.listTeams(b.id).map((t) => [t.id, t]));
  const pages = activeEventTypes(b).map((et) => publicEventType(et, teamsById));
  return { eventTypes: pages, bookingGroups: ORG.groupByType(b.id, pages) };
}

const partnerOf = (et) => { const v = et && et.vendor_id ? VENDORS.byId(et.vendor_id) : null; return v ? VENDORS.publicVendor(v) : null; };
/** The central page: every vendor this company's customers can book. */
function vendorsPage(b, req, res) {
  const v = b.settings.vendors;
  const title = v.page_title || 'Book your vendors';
  res.html(page({ title: `${title} · ${b.name}`, description: v.page_intro || b.settings.tagline, business: b, embed: bool(req.query.embed), scripts: ['common.js', 'vendors.js'],
    data: { business: publicBusiness(b), title, intro: v.page_intro, vendors: VENDORS.directory(b) } }));
}

/** Everything booking.js needs for one page. The admin's Look preview uses it too. */
function bookingPageData(b, et) {
  let services = [];
  try { services = Q.catalog(b.id).map((s) => s.name); } catch { /* ignore */ }
  return { business: publicBusiness(b), partner: partnerOf(et), eventType: Object.assign(publicEventType(et), { steps: stepsWithRoutes(b, et) }), serviceNames: services };
}

module.exports = function publicRoutes(app) {
  // ---------- Pages ----------
  app.get('/b/:slug', (req, res) => {
    const b = getBusiness(req.params.slug);
    const embed = bool(req.query.embed);
    res.html(page({ title: `${b.name} · Book a call`, description: b.settings.tagline, business: b, embed, scripts: ['common.js', 'profile.js'],
      data: { business: publicBusiness(b), ...publicBookingPages(b) } }));
  });

  app.get('/b/:slug/quote', (req, res) => {
    const b = getBusiness(req.params.slug);
    if (!b.settings.quote.enabled) throw new HttpError(404, 'Quotes are not enabled');
    const callEt = b.settings.quote.call_event_type_id ? db.get('SELECT slug FROM event_types WHERE id = ? AND business_id = ? AND active = 1', b.settings.quote.call_event_type_id, b.id) : null;
    const fallbackEt = callEt || db.get('SELECT slug FROM event_types WHERE business_id = ? AND active = 1 AND owner_user_id IS NULL AND vendor_id IS NULL ORDER BY sort, id LIMIT 1', b.id);
    res.html(page({ title: `${b.settings.quote.title} · ${b.name}`, description: b.settings.quote.intro, business: b, embed: bool(req.query.embed), scripts: ['pricing.js', 'common.js', 'quote.js'],
      data: { business: publicBusiness(b), catalog: Q.catalog(b.id), callEventSlug: fallbackEt?.slug || null } }));
  });

  app.get('/b/:slug/:event', (req, res) => {
    const b = getBusiness(req.params.slug);
    // /<company>/vendors is the central page, unless the company has a page of its own by that name.
    if (req.params.event === 'vendors' && !db.get("SELECT 1 x FROM event_types WHERE business_id = ? AND slug = 'vendors' AND active = 1", b.id)) return vendorsPage(b, req, res);
    const et = getEventType(b, req.params.event);
    const style = FSTYLE.bookingStyle(et.settings);
    const fonts = FSTYLE.styleFontLinks(style);
    res.html(page({ title: `${et.name} · ${b.name}`, description: et.description || b.settings.tagline, business: b, embed: bool(req.query.embed),
      head: fonts,
      bodyClass: `form-page booking-page layout-${style.layout}`,
      scripts: ['common.js', 'look.js', 'scheduler.js', 'booking.js'],
      data: bookingPageData(b, et) }));
  });

  // ---------- Sessions (market calendars) ----------
  app.get('/b/:slug/s/:event', (req, res) => {
    const b = getBusiness(req.params.slug);
    const et = SESS.bySlug(b, req.params.event);
    res.html(page({ title: `${et.name} · ${b.name}`, description: et.description || b.settings.tagline, business: b, embed: bool(req.query.embed),
      scripts: ['common.js', 'scheduler.js', 'session.js'],
      data: { business: publicBusiness(b), session: SESS.publicSession(et, b) } }));
  });


  // ---------- Images uploaded for forms ----------
  app.get('/u/:id/:name', (req, res) => {
    const hit = UP.resolve(req.params.id, req.params.name);
    if (!hit) throw new HttpError(404, 'Not found');
    res.setHeader('Content-Type', hit.type);
    // Names are content hashes, so a file at an address never changes.
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('Content-Security-Policy', "default-src 'none'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (req.method === 'HEAD') return res.end();
    res.end(fs.readFileSync(hit.file));
  });

  // ---------- Custom forms ----------
  app.get('/b/:slug/f/:form', (req, res) => {
    const b = getBusiness(req.params.slug);
    const f = FORMS.bySlug(b, req.params.form);
    const style = FORMS.styleOf(f);
    const fonts = FSTYLE.styleFontLinks(style);
    res.html(page({ title: `${f.name} · ${b.name}`, description: f.description || b.settings.tagline, business: b, embed: bool(req.query.embed),
      head: fonts,
      bodyClass: `form-page layout-${style.layout}`,
      scripts: ['common.js', 'look.js', 'scheduler.js', 'form.js'],
      data: { business: publicBusiness(b), form: FORMS.publicForm(b, f) } }));
  });


  app.get('/api/public/b/:slug/f/:form', (req) => {
    const b = getBusiness(req.params.slug);
    return { form: FORMS.publicForm(b, FORMS.bySlug(b, req.params.form)) };
  });

  // Slots for a form's calendar step. The booking page it names owns the hours and the hosts.
  app.get('/api/public/b/:slug/f/:form/slots', async (req) => {
    const b = getBusiness(req.params.slug);
    const f = FORMS.bySlug(b, req.params.form);
    const step = f.steps.find((x) => x.type === 'schedule');
    if (!step || !step.event_type_id) throw new HttpError(409, 'This form has no calendar on it.');
    const row = db.get('SELECT * FROM event_types WHERE id = ? AND business_id = ? AND active = 1', step.event_type_id, b.id);
    if (!row) throw new HttpError(404, 'That calendar is not available.');
    const et = BK.hydrateEt(row);
    const tz = T.isValidTz(req.query.tz) ? req.query.tz : b.timezone;
    const from = T.isDateStr(req.query.from) ? req.query.from : T.utcToZoned(Date.now(), tz).date;
    let to = T.isDateStr(req.query.to) ? req.query.to : T.addDays(from, 30);
    if (to < from) to = from;
    if (Date.parse(to) - Date.parse(from) > 62 * 86400000) to = T.addDays(from, 62);
    const slots = await S.computeSlots(et, from, to, tz);
    const days = {};
    for (const [d, list] of Object.entries(slots)) days[d] = list.map((x) => x.start);
    return { timezone: tz, from, to, days };
  });


  app.post('/api/public/b/:slug/f/:form/submit', async (req) => {
    writeLimit(req);
    const b = getBusiness(req.params.slug);
    const f = FORMS.bySlug(b, req.params.form);
    return FORMS.submit(b, f, req.body || {});
  });


  app.get('/api/public/b/:slug/s/:event', (req) => {
    const b = getBusiness(req.params.slug);
    return { session: SESS.publicSession(SESS.bySlug(b, req.params.event), b) };
  });

  app.get('/api/public/b/:slug/s/:event/slots', async (req) => {
    const b = getBusiness(req.params.slug);
    const et = SESS.bySlug(b, req.params.event);
    const cal = SESS.resolveCalendar(b, et, req.query.calendar);
    const tz = T.isValidTz(req.query.tz) ? req.query.tz : (cal.timezone || b.timezone);
    const from = T.isDateStr(req.query.from) ? req.query.from : T.utcToZoned(Date.now(), tz).date;
    let to = T.isDateStr(req.query.to) ? req.query.to : T.addDays(from, 30);
    if (to < from) to = from;
    if (Date.parse(to) - Date.parse(from) > 62 * 86400000) to = T.addDays(from, 62);
    const slots = await S.computeSlots(et, from, to, tz, { restrictHostIds: [cal.user_id] });
    const days = {};
    for (const [d, list] of Object.entries(slots)) days[d] = list.map((s) => s.start);
    return { timezone: tz, from, to, calendar: cal.slug, days };
  });

  // Book a session on the chosen market's calendar. Booklane takes no payments, so this is the
  // only way in; '/claim' is the older name and stays so an open page keeps working through a deploy.
  const bookSession = async (req) => {
    bookLimit(req);
    const b = getBusiness(req.params.slug);
    const et = SESS.bySlug(b, req.params.event);
    const { booking } = await SESS.bookSession(b, et, req.body || {});
    return { token: booking.token, redirect: `/booking/${booking.token}?new=1` };
  };
  app.post('/api/public/b/:slug/s/:event/book', bookSession);
  app.post('/api/public/b/:slug/s/:event/claim', bookSession);


  // Twilio posts replies here. A STOP must be honoured, so the signature is checked first:
  // without it, anyone could post a forged STOP and silence our messages to a real customer,
  // or a forged reply that looks like it came from them.
  // A Zap (BoothBook "New Booking") telling us a customer booked. Keyed per company; a wrong or
  // missing key looks exactly like a company that has not switched this on.
  const crmLimit = rateLimit({ windowMs: 60000, max: 60 });
  app.post('/api/public/hooks/crm-booked/:slug', (req) => {
    crmLimit(req);
    const business = B.bySlug(req.params.slug);
    const key = req.query.key || req.headers['x-availvo-key'];
    if (!business || !CRM.keyMatches(business.id, key)) throw new HttpError(404, 'Not found');
    const body = req.body && Object.keys(req.body).length ? req.body : (req.rawBody ? Object.fromEntries(new URLSearchParams(req.rawBody)) : {});
    return { ok: true, ...CRM.markBooked(business, body) };
  });

  // Twilio's delivery receipt for a text we sent: delivered, undelivered or failed, with a code.
  app.post('/api/public/sms/status', (req, res) => {
    const params = req.rawBody ? Object.fromEntries(new URLSearchParams(req.rawBody)) : {};
    // Signed by the account that sent the text, so it is checked with that company's own token.
    let businessId = null;
    try {
      businessId = sms.verifyForAccount(sms.statusUrl(), params, req.headers['x-twilio-signature']);
    } catch (e) {
      res.statusCode = 403;
      return res.text('', 'text/plain');
    }
    // A report only ever updates a text of the company whose account sent it.
    try { MSG.recordSmsStatus({ sid: params.MessageSid, status: params.MessageStatus, errorCode: params.ErrorCode, businessId }); } catch (e) { console.error('[sms status]', e.message); }
    return res.text('', 'text/plain');
  });

  app.post('/api/public/sms/inbound', (req, res) => {
    const params = req.rawBody ? Object.fromEntries(new URLSearchParams(req.rawBody)) : {};
    // Every company's number posts to this one address. Twilio says which account it is, the
    // signature is checked with that company's own token, and the reply is filed under that company.
    let businessId = null;
    try {
      businessId = sms.verifyForAccount(`${baseUrl()}/api/public/sms/inbound`, params, req.headers['x-twilio-signature']);
    } catch (e) {
      console.error('[sms inbound] rejected:', e.message);
      res.statusCode = 403;
      return res.text('<Response/>', 'text/xml');
    }
    let result = null;
    try {
      result = MSG.handleInboundSms({ from: params.From, to: params.To, body: params.Body, sid: params.MessageSid, businessId });
    } catch (e) {
      console.error('[sms inbound]', e.message);
    }
    // Twilio sends its own STOP confirmation, so stay quiet and do not double-reply.
    res.set('X-Booklane-Action', (result && result.action) || 'none');
    // A host answering the after-call question gets a short confirmation back.
    if (result && result.reply) {
      const xml = String(result.reply).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      return res.text(`<Response><Message>${xml}</Message></Response>`, 'text/xml');
    }
    return res.text('<Response/>', 'text/xml');
  });

  app.get('/q/:token', (req, res) => {
    const q = Q.byToken(req.params.token);
    if (!q) throw new HttpError(404, 'Quote not found');
    const b = B.byId(q.business_id);
    const callEt = b.settings.quote.call_event_type_id ? db.get('SELECT slug FROM event_types WHERE id = ? AND business_id = ? AND active = 1', b.settings.quote.call_event_type_id, b.id) : db.get('SELECT slug FROM event_types WHERE business_id = ? AND active = 1 AND owner_user_id IS NULL AND vendor_id IS NULL ORDER BY sort, id LIMIT 1', b.id);
    res.set('X-Robots-Tag', 'noindex');
    res.html(page({ title: `Your quote · ${b.name}`, business: b, scripts: ['pricing.js', 'common.js', 'quote-view.js'],
      data: { business: publicBusiness(b), quote: Q.publicQuote(q, b), catalog: Q.catalog(b.id), callEventSlug: callEt?.slug || null } }));
  });

  app.get('/booking/:token', (req, res) => {
    const bk = db.get("SELECT * FROM bookings WHERE token = ? AND status != 'deleted'", req.params.token);
    if (!bk) throw new HttpError(404, 'Booking not found');
    const { et, business, host } = BK.bookingView(bk);
    const partner = partnerOf(et);
    res.set('X-Robots-Tag', 'noindex');
    res.html(page({ title: `Your booking · ${business.name}`, business, scripts: ['common.js', 'scheduler.js', 'manage.js'],
      data: { business: publicBusiness(business), partner, eventType: et ? publicEventType(et) : null, booking: bookingPublic(bk, et, business, host), reschedule: bool(req.query.reschedule) } }));
  });

  // ---------- The host's one-tap answer to "how did the call go?" ----------
  // The link in the after-call text. Opening it changes nothing (phones preview links before
  // anyone taps them); only the buttons on the page do. The token is the host's key to this one
  // call, and all it can do is say how that call went.
  const hostCheckView = (bk) => {
    const { et, business, host } = BK.bookingView(bk);
    const hostTz = bk.host_user_id ? (db.get('SELECT timezone FROM users WHERE id = ?', bk.host_user_id) || {}).timezone : null;
    return { business, call: { name: bk.name || bk.email || 'the customer', start: bk.start_utc, event_name: et?.name || null, host: host?.name || null,
      timezone: T.isValidTz(hostTz) ? hostTz : business.timezone, status: bk.status, outcome: bk.outcome || null, noun: MSG.meetingNoun(et) } };
  };
  app.get('/hc/:token', (req, res) => {
    const bk = MSG.hostCheckByToken(req.params.token);
    res.set('X-Robots-Tag', 'noindex');
    res.set('Cache-Control', 'no-store');
    if (!bk) {
      return res.html(page({ title: 'This link has expired', scripts: ['common.js', 'host-check.js'], data: { expired: true } }));
    }
    const v = hostCheckView(bk);
    res.html(page({ title: `How did the call go? · ${v.business.name}`, business: v.business, scripts: ['common.js', 'host-check.js'],
      data: { business: publicBusiness(v.business), call: v.call, token: req.params.token } }));
  });
  app.post('/api/public/host-check/:token', (req) => {
    writeLimit(req);
    const bk = MSG.hostCheckByToken(req.params.token);
    if (!bk) throw new HttpError(404, 'This link has expired. You can still mark the call on the Bookings page.');
    if (bk.status === 'cancelled') throw new HttpError(409, 'This call was cancelled, so there is nothing to mark.');
    const answer = String(req.body?.answer || '');
    if (!MSG.OUTCOMES.includes(answer)) throw new HttpError(422, 'Pick one of the four answers.');
    const r = MSG.answerHostCheck(bk, answer, { via: 'from the text link' });
    return { ok: true, outcome: r.outcome, already_booked: r.already, follow_ups_queued: r.follow_ups_queued };
  });

  function bookingPublic(bk, et, business, host) {
    const start = Date.parse(bk.start_utc), end = Date.parse(bk.end_utc);
    const noun = BK.nounOf(et);
    const summary = BK.summaryOf(et, business, noun);
    return { token: bk.token, status: bk.status, start: bk.start_utc, end: bk.end_utc, timezone: bk.invitee_tz, name: bk.name, email: bk.email, location: bk.location,
      host: partnerOf(et)?.name || host?.name, event_name: et?.name, noun, duration_min: et?.duration_min, cancel_reason: bk.cancel_reason,
      guests: BK.guestsOf(bk), guests_allowed: BK.guestsAllowed(et), guest_label: et?.kind === 'session' ? (et.settings?.session?.guest_label || 'Invite someone to this session') : (et?.settings?.guest_label || ''), max_guests: BK.MAX_GUESTS, is_past: start < Date.now(),
      google_link: googleCalendarLink({ start, end, summary, location: bk.location, description: B.linkFor(business, `/booking/${bk.token}`) }), ics_url: `/api/public/bookings/${bk.token}/ics` };
  }

  // ---------- Booking API ----------
  app.get('/api/public/b/:slug/e/:event/slots', async (req) => {
    const b = getBusiness(req.params.slug);
    const et = getEventType(b, req.params.event);
    const tz = T.isValidTz(req.query.tz) ? req.query.tz : b.timezone;
    const from = T.isDateStr(req.query.from) ? req.query.from : T.utcToZoned(Date.now(), tz).date;
    let to = T.isDateStr(req.query.to) ? req.query.to : T.addDays(from, 30);
    if (to < from) to = from;
    if (Date.parse(to) - Date.parse(from) > 62 * 86400000) to = T.addDays(from, 62);
    const exclude = req.query.reschedule ? db.get("SELECT id FROM bookings WHERE token = ? AND status != 'deleted'", req.query.reschedule)?.id : undefined;
    const slots = await S.computeSlots(et, from, to, tz, { excludeBookingId: exclude });
    const days = {};
    for (const [d, list] of Object.entries(slots)) days[d] = list.map((s) => s.start);
    return { timezone: tz, from, to, days };
  });

  app.post('/api/public/b/:slug/leads', (req) => {
    createLimit(req);
    const b = getBusiness(req.params.slug);
    const body = req.body || {};
    let et = null;
    if (body.event_type_slug) et = db.get('SELECT id FROM event_types WHERE business_id = ? AND slug = ?', b.id, body.event_type_slug);
    const lead = L.createLead(b, { source: body.source === 'quote' ? 'quote' : 'booking', eventTypeId: et?.id, meta: { ...(body.meta || {}), user_agent: req.headers['user-agent'] } });
    B.logActivity(b.id, lead.id, 'started', `Started the ${lead.source === 'quote' ? 'quote builder' : 'booking form'}`);
    return { token: lead.token };
  });

  app.get('/api/public/leads/:token', (req) => {
    const lead = L.byToken(req.params.token);
    if (!lead) throw new HttpError(404, 'Not found');
    return L.publicLead(lead);
  });

  const patchLead = (req) => {
    writeLimit(req);
    const lead = L.byToken(req.params.token);
    if (!lead) throw new HttpError(404, 'Not found');
    const updated = L.updateLead(lead, req.body || {});
    return { ok: true, status: updated.status };
  };
  app.patch('/api/public/leads/:token', patchLead);
  app.post('/api/public/leads/:token/beacon', (req, res) => { try { patchLead(req); } catch { /* beacons are fire-and-forget */ } res.statusCode = 204; res.end(); });

  app.post('/api/public/b/:slug/e/:event/book', async (req) => {
    bookLimit(req);
    const b = getBusiness(req.params.slug);
    const et = getEventType(b, req.params.event);
    const body = req.body || {};
    let lead = body.lead_token ? L.byToken(body.lead_token) : null;
    if (lead && lead.business_id !== b.id) lead = null;
    if (!lead) lead = L.createLead(b, { source: 'booking', eventTypeId: et.id });
    let quote = body.quote_token ? Q.byToken(body.quote_token) : null;
    if (quote && quote.business_id !== b.id) quote = null;
    if (!body.answers || typeof body.answers !== 'object' || Array.isArray(body.answers)) body.answers = {};
    if (quote) body.answers.quote_total = String(quote.total);
    const contact = body.contact && typeof body.contact === 'object' ? body.contact : {};
    // An answer can send them to another page's calendar, e.g. an existing client to the planning team.
    const routed = routedEventType(b, et, body.answers);
    if (routed) body.answers.routed_to = routed.name;
    const booking = await BK.createBooking({ business: b, et: routed || et, contactEt: et, startIso: body.start, tz: body.timezone, contact, answers: body.answers || {}, guests: BK.guestsAllowed(et) ? body.guests : [], lead, quote, placeId: routed ? undefined : body.place_id });
    if (quote) db.run("UPDATE quotes SET next_step = 'call', status = CASE WHEN status = 'draft' THEN 'submitted' ELSE status END, updated_at = datetime('now') WHERE id = ?", quote.id);
    return { token: booking.token, redirect: `/booking/${booking.token}?new=1` };
  });

  app.get('/api/public/bookings/:token/ics', (req, res) => {
    const bk = db.get("SELECT * FROM bookings WHERE token = ? AND status != 'deleted'", req.params.token);
    if (!bk) throw new HttpError(404, 'Not found');
    const { et, business, host } = BK.bookingView(bk);
    res.set('Content-Disposition', 'attachment; filename="booking.ics"');
    res.text(buildIcs({ guests: BK.guestsOf(bk), uid: `booking-${bk.id}-${bk.token.slice(0, 8)}@booklane`, start: Date.parse(bk.start_utc), end: Date.parse(bk.end_utc), summary: BK.summaryOf(et, business, 'call'),
      description: B.linkFor(business, `/booking/${bk.token}`), location: bk.location, organizerName: business.name, organizerEmail: host?.email, attendeeName: bk.name, attendeeEmail: bk.email, method: 'PUBLISH', cancelled: bk.status === 'cancelled' }), 'text/calendar; charset=utf-8');
  });

  // The manage link is the customer's, so holding it is what lets someone change the guest list.
  // Every add can send email to a new address, so it shares the tight booking limit.
  app.post('/api/public/bookings/:token/guests', async (req) => {
    bookLimit(req);
    const bk = db.get("SELECT * FROM bookings WHERE token = ? AND status != 'deleted'", req.params.token);
    if (!bk) throw new HttpError(404, 'Not found');
    return { guests: BK.guestsOf(await BK.addGuests(bk, req.body?.emails)) };
  });

  app.post('/api/public/bookings/:token/guests/remove', async (req) => {
    bookLimit(req);
    const bk = db.get("SELECT * FROM bookings WHERE token = ? AND status != 'deleted'", req.params.token);
    if (!bk) throw new HttpError(404, 'Not found');
    return { guests: BK.guestsOf(await BK.removeGuest(bk, req.body?.email)) };
  });

  app.post('/api/public/bookings/:token/cancel', async (req) => {
    writeLimit(req);
    const bk = db.get("SELECT * FROM bookings WHERE token = ? AND status != 'deleted'", req.params.token);
    if (!bk) throw new HttpError(404, 'Not found');
    await BK.cancelBooking(bk, req.body?.reason, 'invitee');
    return { ok: true };
  });

  app.post('/api/public/bookings/:token/reschedule', async (req) => {
    bookLimit(req);
    const bk = db.get("SELECT * FROM bookings WHERE token = ? AND status != 'deleted'", req.params.token);
    if (!bk) throw new HttpError(404, 'Not found');
    const updated = await BK.rescheduleBooking(bk, req.body?.start, req.body?.timezone);
    return { ok: true, start: updated.start_utc };
  });

  // ---------- Quote API ----------
  app.post('/api/public/b/:slug/quotes', (req) => {
    createLimit(req);
    const b = getBusiness(req.params.slug);
    const body = req.body || {};
    let lead = body.lead_token ? L.byToken(body.lead_token) : null;
    if (lead && lead.business_id !== b.id) lead = null;
    if (!lead) {
      lead = L.createLead(b, { source: 'quote', meta: { ...(body.meta || {}), user_agent: req.headers['user-agent'] } });
      B.logActivity(b.id, lead.id, 'started', 'Started the quote builder');
    }
    const q = Q.createQuote(b, lead);
    return { token: q.token, lead_token: lead.token };
  });

  app.get('/api/public/quotes/:token', (req) => {
    const q = Q.byToken(req.params.token);
    if (!q) throw new HttpError(404, 'Not found');
    return Q.publicQuote(q, B.byId(q.business_id));
  });

  app.patch('/api/public/quotes/:token', (req) => {
    writeLimit(req);
    const q = Q.byToken(req.params.token);
    if (!q) throw new HttpError(404, 'Not found');
    const b = B.byId(q.business_id);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const locked = !['draft', 'submitted'].includes(q.status);
    if (locked && (body.details || body.selections)) throw new HttpError(409, 'This quote is locked because a contract was requested. Contact us to make changes.');
    if (body.details) db.run("UPDATE quotes SET details = ?, updated_at = datetime('now') WHERE id = ?", JSON.stringify({ ...db.json(q.details, {}), ...Q.sanitizeDetails({ ...db.json(q.details, {}), ...body.details }, b) }), q.id);
    if (body.selections) Q.recalc(b, q, Q.sanitizeSelections(body.selections));
    let lead = q.lead_id ? db.get('SELECT * FROM leads WHERE id = ?', q.lead_id) : null;
    // The lead this quote belonged to can be gone - deleted in the admin while the customer still
    // had the page open. Without this, they retype their details, every save quietly lands nowhere,
    // and nothing they do will ever let them request a contract. Give the quote a lead again.
    if (!lead && body.contact && typeof body.contact === 'object') {
      lead = L.createLead(b, { source: 'quote', meta: { user_agent: req.headers['user-agent'] } });
      db.run('UPDATE quotes SET lead_id = ? WHERE id = ?', lead.id, q.id);
      B.logActivity(b.id, lead.id, 'started', 'Came back to a quote whose contact record was gone');
    }
    if (lead) {
      const details = db.json(Q.byToken(q.token).details, {});
      const quoteAnswers = { event_type: details.event_type, event_date: details.event_date, venue: details.venue, city: details.city, guests: details.guests };
      const fresh = Q.byToken(q.token);
      const services = db.json(fresh.line_items, []).map((l) => l.name);
      const extra = services.length ? { services, quote_total: String(fresh.total) } : {};
      L.updateLead(lead, { ...body, answers: { ...Object.fromEntries(Object.entries(quoteAnswers).filter(([, v]) => v)), ...extra } });
    }
    return Q.publicQuote(Q.byToken(q.token), b);
  });

  async function quoteAction(req, fn) {
    bookLimit(req);
    const q = Q.byToken(req.params.token);
    if (!q) throw new HttpError(404, 'Not found');
    const b = B.byId(q.business_id);
    // A missing lead is handled downstream as missing contact details, which the page answers by
    // walking the customer back to the contact step. A flat error here would strand them instead.
    const lead = q.lead_id ? db.get('SELECT * FROM leads WHERE id = ?', q.lead_id) : null;
    return fn(b, q, lead);
  }
  app.post('/api/public/quotes/:token/submit', (req) => quoteAction(req, async (b, q, lead) => ({ quote: Q.publicQuote(await Q.submitQuote(b, q, lead), b) })));
  app.post('/api/public/quotes/:token/contract', (req) => quoteAction(req, async (b, q, lead) => {
    const r = await Q.requestContract(b, q, lead, req.body || {});
    return { quote: Q.publicQuote(r.quote, b) };
  }));
  app.post('/api/public/quotes/:token/callback', (req) => quoteAction(req, async (b, q, lead) => ({ quote: Q.publicQuote(await Q.requestCallback(b, q, lead, req.body || {}), b) })));

  // Is the business free on a given event date? Used by the "we're available" step.
  app.get('/api/public/b/:slug/date-check', (req) => {
    const b = getBusiness(req.params.slug);
    const date = String(req.query.date || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new HttpError(400, 'Pick a date first.');
    // The note stays in the admin: it can hold a client's name, and this answer is public.
    const hit = db.get('SELECT 1 FROM blocked_dates WHERE business_id = ? AND date = ?', b.id, date);
    return { date, available: !hit };
  });

  // ---------- Embed script ----------
  app.get('/embed.js', (req, res) => {
    res.set('Cache-Control', 'public, max-age=300');
    // Served from a company's domain, the frames it opens come from that domain too.
    res.text(`(function(){var base=${JSON.stringify(req.hostBusiness ? B.baseFor(req.hostBusiness) : baseUrl())};
function src(){try{return encodeURIComponent(location.href.slice(0,500))}catch(e){return ''}}
function stitle(){try{return encodeURIComponent((document.title||'').slice(0,120))}catch(e){return ''}}
function frame(url,el){var f=document.createElement('iframe');f.src=url+(url.indexOf('?')>-1?'&':'?')+'embed=1&src='+src()+'&stitle='+stitle();f.style.cssText='width:100%;border:0;height:640px;display:block;color-scheme:normal';f.setAttribute('title','${APP_NAME} booking');f.setAttribute('loading','lazy');el.appendChild(f);return f}
window.addEventListener('message',function(e){if(e.origin!==base||!e.data||e.data.type!=='booklane:height')return;var fs=document.querySelectorAll('iframe');for(var i=0;i<fs.length;i++){if(fs[i].contentWindow===e.source){fs[i].style.height=e.data.height+'px'}}});
function inline(){var els=document.querySelectorAll('[data-booklane]');for(var i=0;i<els.length;i++){var el=els[i];if(el.__bl)continue;el.__bl=1;frame(base+'/'+el.getAttribute('data-booklane').replace(/^\\//,''),el)}}
function popup(path){var o=document.createElement('div');o.style.cssText='position:fixed;inset:0;background:rgba(15,12,30,.6);z-index:2147483646;display:flex;align-items:center;justify-content:center;padding:16px';var box=document.createElement('div');box.style.cssText='background:#fff;border-radius:16px;width:100%;max-width:980px;max-height:92vh;overflow:auto;position:relative';var x=document.createElement('button');x.innerHTML='&times;';x.setAttribute('aria-label','Close');x.style.cssText='position:absolute;top:8px;right:12px;font-size:28px;background:none;border:0;cursor:pointer;z-index:2';x.onclick=function(){o.remove()};o.onclick=function(e){if(e.target===o)o.remove()};box.appendChild(x);o.appendChild(box);document.body.appendChild(o);frame(base+'/'+path.replace(/^\\//,''),box)}
function cta(el){if(el.__bl)return;el.__bl=1;
var path=el.getAttribute('data-booklane-cta').replace(/^\\//,'');
var fieldName=el.getAttribute('data-field')||'event_date';
var label=el.getAttribute('data-label')||'';
var btn=el.getAttribute('data-button')||'Check availability';
var ph=el.getAttribute('data-placeholder')||'';
var color=el.getAttribute('data-color')||'';
var itype=/date/.test(fieldName)?'date':/phone|tel/.test(fieldName)?'tel':/email/.test(fieldName)?'email':'text';
var f=document.createElement('form');
f.style.cssText='display:flex;flex-wrap:wrap;gap:8px;align-items:flex-end;font:inherit';
var wrap=document.createElement('label');
wrap.style.cssText='display:flex;flex-direction:column;gap:4px;flex:1;min-width:180px;font:inherit';
if(label){var sp=document.createElement('span');sp.textContent=label;sp.style.cssText='font-size:14px;font-weight:600';wrap.appendChild(sp)}
var input=document.createElement('input');
input.type=itype;input.name=fieldName;input.placeholder=ph;input.required=true;
input.style.cssText='font:inherit;padding:12px 14px;border:1px solid rgba(0,0,0,.18);border-radius:10px;width:100%;box-sizing:border-box;background:#fff';
if(itype==='date'){try{input.min=new Date().toISOString().slice(0,10)}catch(e){}}
wrap.appendChild(input);
var go=document.createElement('button');
go.type='submit';go.textContent=btn;
go.style.cssText='font:inherit;font-weight:700;padding:12px 20px;border:0;border-radius:10px;cursor:pointer;color:#fff;background:'+(color||'#5b3df5');
f.appendChild(wrap);f.appendChild(go);
f.addEventListener('submit',function(e){e.preventDefault();
  var v=(input.value||'').trim();if(!v){input.focus();return}
  popup(path+(path.indexOf('?')>-1?'&':'?')+encodeURIComponent(fieldName)+'='+encodeURIComponent(v));
});
el.appendChild(f)}
function ctas(){var els=document.querySelectorAll('[data-booklane-cta]');for(var i=0;i<els.length;i++)cta(els[i])}
window.Availvo=window.Booklane={popup:popup,inline:inline,ctas:ctas};
document.addEventListener('click',function(e){var t=e.target.closest&&e.target.closest('[data-booklane-popup]');if(t){e.preventDefault();popup(t.getAttribute('data-booklane-popup'))}});
function init(){inline();ctas()}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',init);else init();})();`, 'application/javascript; charset=utf-8');
  });
};

// The admin's booking page preview builds the same page data.
module.exports.bookingPageData = (b, et) => bookingPageData(b, BK.hydrateEt(Object.assign({}, et)));
