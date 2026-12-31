'use strict';
// Default settings for businesses and event types. Stored settings are deep-merged over these.

const BUSINESS_SETTINGS = {
  // Vendors customers can book through this company (services/vendors.js).
  vendors: {
    page_title: '', page_intro: '',
    remind_3d: true, remind_1d: true, remind_2h: true, texts: true,
    recap_after_min: 30, recap_emails: [], notify_on_booking: false,
  },
  tagline: 'Book a quick call or build your own quote in minutes.',
  about: '',
  urgency_text: '',
  trust_points: ['Instant confirmation', 'No pressure', 'Your info is safe'],
  sms_consent_text: 'I agree to receive text messages about my inquiry. Msg & data rates may apply. Reply STOP to opt out.',
  privacy_note: 'We never share your details.',
  // The "Check a date" box under the booking calendar. Off until a company turns it on, because the
  // event check answers from the booked dates list and an empty list says every date is open.
  date_check: {
    meeting: false,
    event: false,
    available_text: '',
    taken_text: '',
  },
  // The brand kit: the company's colours, fonts and logo treatment, used by every public page.
  // The accent colour and the logo itself live on the business row (brand_color, logo_url). A
  // page's own Look can still override any of these. Blank colours mean the built-in palette.
  brand: {
    button_text: '', background: '', surface: '', text: '', heading_color: '',
    font: 'Plus Jakarta Sans', heading_font: '',
    // The company's own font files (uploaded), which win over the names above.
    font_file: '', font_file_name: '', heading_font_file: '', heading_font_file_name: '',
    font_size: 15, heading_size: 26,
    // Behind an embedded page: 'transparent' (the website shows through), 'page' (the page
    // background above) or 'custom' (embed_color).
    embed_background: 'transparent', embed_color: '',
    // 'tile' crops the logo into a rounded square on the accent colour; 'plain' shows it as it is.
    logo_style: 'tile',
  },
  leads: {
    abandoned_after_min: 30,
    notify_team_on_partial: true,
    partial_requires_contact: true,
    send_recovery_email: false,
    recovery_delay_min: 60,
  },
  // Text the host a few minutes after each call ends to ask whether the customer picked up.
  // Replying 1 records it as held, 2 marks the booking a no-show.
  host_check: { enabled: false, after_min: 10 },
  notifications: { team_emails: [], contract_emails: [], partial_emails: [], reply_emails: [], booking_emails_to: 'host', notify_on_booking: true, notify_on_contract: true, notify_on_callback: true, notify_on_quote: true },
  quote: {
    enabled: true,
    title: 'Build your quote',
    intro: 'Pick the services you want and see your price instantly. No hidden fees.',
    currency: 'USD',
    tax_rate: 0,
    deposit_type: 'percent',
    deposit_value: 30,
    bundle_discounts: [],
    bundles: [],
    expires_days: 14,
    contact_step_position: 'before_review',
    event_types: ['Wedding', 'Corporate event', 'Birthday / Celebration', 'Other'],
    // The questions on the quote builder's first step. Edit, reorder or delete any of them.
    fields: [
      { id: 'event_type', label: 'What are you celebrating?', type: 'choice', options: [], required: false, full: true },
      { id: 'event_date', label: 'Event date', type: 'date', options: [], required: true, full: false },
      { id: 'city', label: 'City / area', type: 'choice_select', options: [], required: false, full: false },
      { id: 'venue', label: 'Venue (if you have one)', type: 'text', options: [], required: false, full: true },
      { id: 'guests', label: 'Guest count', type: 'choice', options: [], required: false, full: true },
    ],
    ask_last_name: true, ask_phone: true, require_phone: true, ask_company: false,
    guest_ranges: ['Under 50', '50-100', '100-150', '150-250', '250+'],
    cities: [],
    require_event_date: true,
    call_event_type_id: null,
    next_steps: { contract: true, book_call: true, callback: true },
    terms: 'This quote is an estimate based on the selections above. Final pricing is confirmed in your contract. A deposit secures your date.',
    // The contract step asks for what the paperwork cannot be written without, and nothing else.
    // Times, a billing address and a planner are real things some businesses need, so they stay
    // available - but off, because every extra box on the last screen costs completed requests.
    contract_fields: { billing_address: false, event_start_time: false, event_end_time: false, venue_address: false, planner_name: false },
  },
  integrations: {
    boothbook: {
      enabled: false,
      url: '',
      key: '',
      secret: '',
      format: 'form',
      push_on: ['contract.requested'],
      field_map: {
        first_name: 'first_name', last_name: 'last_name', email: 'email', phone: 'telephone',
        event_date: 'event_date', event_type: 'event_type', venue: 'venue_name', notes: 'notes',
      },
      static_fields: {},
    },
    webhook: { enabled: false, url: '', secret: '', events: ['lead.partial', 'lead.completed', 'booking.created', 'booking.cancelled', 'quote.submitted', 'contract.requested', 'callback.requested'] },
  },
};

// Asked when a customer books a vendor (a tasting at the caterer's own place).
const VENDOR_STEPS = (business, vendor, meeting) => [
  { key: 'schedule', type: 'schedule', title: `Pick a time for your ${meeting}`, subtitle: '' },
  {
    key: 'contact', type: 'contact', title: 'Who is coming?',
    subtitle: `We share this with ${vendor} so they can get ready for you. By giving your mobile number you agree to texts about this ${meeting} from ${business}. Reply STOP to opt out.`,
    fields: { first_name: 'required', last_name: 'required', email: 'required', phone: 'required', sms_consent: 'hidden' },
  },
  {
    key: 'details', type: 'questions', title: 'A few details', subtitle: 'So they can prepare the right things for you.',
    questions: [
      { id: 'event_date', label: 'Your event date', type: 'date', options: [], required: false, display: 'list' },
      { id: 'event_guest_count', label: 'About how many guests at your event?', type: 'number', options: [], required: false, display: 'list' },
      { id: 'people_attending', label: `How many people are coming to the ${meeting}?`, type: 'number', options: [], required: false, display: 'list' },
      { id: 'allergies_and_requests', label: 'Allergies, dietary needs or anything you would love to see?', type: 'textarea', options: [], required: false, display: 'list' },
    ],
  },
];

const DEFAULT_STEPS = () => [
  { key: 'schedule', type: 'schedule', title: 'Pick a time that works for you', subtitle: '' },
  {
    key: 'contact', type: 'contact', title: 'Who are we talking to?', subtitle: 'So we can confirm your call.',
    fields: { first_name: 'required', last_name: 'required', email: 'required', phone: 'required', sms_consent: 'optional' },
  },
  {
    key: 'interests', type: 'questions', title: 'What are you interested in?', subtitle: 'Pick all that apply.',
    questions: [{ id: 'services', label: 'Services', type: 'multi', options: ['Not sure yet'], required: false, display: 'cards' }],
  },
  {
    key: 'details', type: 'questions', title: 'Tell us about your event', subtitle: 'Anything helps. All optional.',
    questions: [
      { id: 'event_date', label: 'Event date', type: 'date', required: false },
      { id: 'venue', label: 'Venue or city', type: 'text', required: false, placeholder: 'e.g. The Grand Ballroom, Houston' },
      { id: 'notes', label: 'Anything else we should know?', type: 'textarea', required: false },
    ],
  },
];

const LOCATION_TYPES = {
  phone: 'Phone call (we call you)',
  google_meet: 'Google Meet',
  teams: 'Microsoft Teams',
  zoom: 'Zoom / video link',
  in_person: 'In person',
  custom: 'Custom',
};

// A short, date-first form: get the date and a phone number before asking for anything else,
// tell them whether the date is open, then offer a time.
const QUICK_DATE_STEPS = () => [
  {
    key: 'date', type: 'questions', title: "What's your wedding date?", subtitle: 'We\u2019ll check it against our calendar right now.',
    questions: [{ id: 'event_date', label: 'Event date', type: 'date', options: [], required: true, display: 'list' }],
  },
  {
    key: 'contact', type: 'contact', title: 'Where can we reach you?', subtitle: 'Name and number is all we need to check your date.',
    fields: { first_name: 'required', last_name: 'optional', email: 'optional', phone: 'required', sms_consent: 'optional' },
  },
  { key: 'availability', type: 'availability', title: 'Checking your date\u2026', subtitle: '', date_question_id: 'event_date', available_text: '', unavailable_text: '', cta: 'Set up a call' },
  { key: 'schedule', type: 'schedule', title: 'Pick a time for your consult call', subtitle: 'Fifteen minutes, no pressure.' },
];

// A session: pick a calendar (only when there is more than one), give your details, then pick a
// time. Booklane takes no payments, so nothing here is a price. Every label is editable, and the
// same shape covers an album design session as covers an engagement shoot.
const SESSION_SETTINGS = {
  // The "which one?" step only appears when the session has more than one calendar behind it.
  choose_label: 'Which city are you in?',
  choose_hint: 'So we show you the right calendar.',
  // An optional field for the number on their contract, so staff can match the booking to a file.
  ask_booking_number: false,
  booking_number_label: 'Booking number',
  booking_number_hint: 'It’s on your contract and your confirmation email.',
  booking_number_required: false,
  intro_heading: '',
  intro_blurb: '',
  book_cta: 'Pick a time',
  confirm_cta: 'Confirm my session',
  guest_label: 'Invite someone to this session',
};

const SESSION_STEPS = () => [
  {
    key: 'contact', type: 'contact', title: 'Who is this session for?', subtitle: 'So we can send your confirmation.',
    fields: { first_name: 'required', last_name: 'required', email: 'required', phone: 'required', sms_consent: 'optional' },
  },
];

// The markets Weddings Unlimited shoots in. Each becomes a calendar with its own hours.
const DEFAULT_MARKETS = [
  { name: 'Houston', timezone: 'America/Chicago' },
  { name: 'Austin', timezone: 'America/Chicago' },
  { name: 'San Antonio', timezone: 'America/Chicago' },
  { name: 'Dallas / Fort Worth', timezone: 'America/Chicago' },
  { name: 'Phoenix', timezone: 'America/Phoenix' },
];

// Seeded session products. Each is a booking page on the market calendars.
const DEFAULT_SESSION_PRODUCTS = [
  { name: 'Engagement Session', slug: 'engagement-session', duration_min: 90, description: 'A relaxed shoot before the wedding, so you are comfortable in front of the camera on the day.' },
  { name: 'Bridal Session', slug: 'bridal-session', duration_min: 120, description: 'A dedicated portrait session in your dress before the wedding.' },
  { name: 'Boudoir Session', slug: 'boudoir-session', duration_min: 90, description: 'A private, guided session in a comfortable studio setting.' },
  { name: 'Anniversary Session', slug: 'anniversary-session', duration_min: 90, description: 'Celebrate the year with new portraits.' },
];

module.exports = { VENDOR_STEPS, BUSINESS_SETTINGS, DEFAULT_STEPS, QUICK_DATE_STEPS, SESSION_SETTINGS, SESSION_STEPS, DEFAULT_MARKETS, DEFAULT_SESSION_PRODUCTS, LOCATION_TYPES };
