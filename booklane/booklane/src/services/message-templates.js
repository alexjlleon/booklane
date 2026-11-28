'use strict';
// Ready-made reminder automations, shared by every company on the platform.
//
// They live in code rather than in any one company's data, so every account sees the same
// library and an improvement here reaches everyone. Adding one copies it into that company's own
// automations (tagged with `template_key`), where it can be edited like anything else; editing a
// company's copy never changes the template.
//
// Writing rules for the copy:
//   - Texts use straight quotes and no emoji, so they stay in the cheaper GSM-7 encoding.
//   - Every text says how to opt out.
//   - Nothing names an industry, so the wording suits any business.
//   - Merge fields that can be empty carry a fallback, e.g. {{first_name|there}}.

const TEMPLATES = [
  {
    key: 'call-booked',
    name: 'Looking forward to it (when booked)',
    blurb: 'Goes out the moment someone books, so they know it is set, when, and who it is with.',
    trigger: 'booked', offset_min: 0,
    subject: "You're booked, {{first_name|there}}! Your {{meeting}} is {{weekday}} at {{time_tz}}",
    body_html: [
      'Hi {{first_name|there}},',
      'Thanks for booking with us. Your {{meeting}} with {{business_name}} is set for {{when}}.',
      'Where: {{location|We will send the details beforehand.}}\nWith: {{host|our team}}',
      '{{phone_note}}',
      'If something comes up, you can move or cancel it with the button below.',
      'See you then,\n{{sign_off}}',
    ].join('\n\n'),
    sms_body: "Hi {{first_name|there}}, you're booked! Your {{meeting}} is {{weekday}} at {{time_tz}}. Need to change it? {{manage_url}} - {{from_name}}. Reply STOP to opt out.",
  },
  {
    key: 'call-3-days',
    name: 'Reminder, 3 days before',
    blurb: 'An early heads-up, so there is time to move it if the day no longer works.',
    trigger: 'before', offset_min: 3 * 1440,
    subject: 'Coming up {{weekday}}: your {{meeting}} with {{business_name}}',
    body_html: [
      'Hi {{first_name|there}},',
      'Just a heads-up that your {{meeting}} with {{business_name}} is coming up on {{when}}.',
      'Where: {{location|We will send the details beforehand.}}\nWith: {{host|our team}}',
      'If the day no longer works, you can pick a new time with the button below.',
      'See you then,\n{{sign_off}}',
    ].join('\n\n'),
    sms_body: "Hi {{first_name|there}}, a heads-up: your {{meeting}} is {{weekday}} at {{time_tz}}. Need a different time? {{manage_url}} - {{from_name}}. Reply STOP to opt out.",
  },
  {
    key: 'call-1-day',
    name: 'Reminder, 1 day before',
    blurb: 'The classic day-before reminder.',
    trigger: 'before', offset_min: 1440,
    subject: 'Tomorrow at {{time_tz}}: your {{meeting}} with {{business_name}}',
    body_html: [
      'Hi {{first_name|there}},',
      'A quick reminder that your {{meeting}} with {{business_name}} is tomorrow, {{when}}.',
      'Where: {{location|We will send the details beforehand.}}\nWith: {{host|our team}}',
      '{{phone_note}}',
      'If you have questions you would like us to cover, just reply to this email and we will come ready. Need a different time? Use the button below.',
      'See you then,\n{{sign_off}}',
    ].join('\n\n'),
    sms_body: "Hi {{first_name|there}}, reminder: your {{meeting}} is tomorrow at {{time_tz}}. Need to change it? {{manage_url}} - {{from_name}}. Reply STOP to opt out.",
  },
  {
    key: 'call-2-hours',
    name: 'Reminder, 2 hours before',
    blurb: 'A same-day nudge, which is what cuts no-shows the most.',
    trigger: 'before', offset_min: 120,
    subject: 'Today at {{time_tz}}: your {{meeting}} with {{business_name}}',
    body_html: [
      'Hi {{first_name|there}},',
      'Just a reminder that your {{meeting}} with {{business_name}} is today at {{time_tz}}.',
      'Where: {{location|We will send the details shortly.}}\nWith: {{host|our team}}',
      '{{phone_note}}',
      'Running late or need another time? Use the button below and we will make it work.',
      'See you soon,\n{{sign_off}}',
    ].join('\n\n'),
    sms_body: "Hi {{first_name|there}}, your {{meeting}} is today at {{time_tz}}. {{pickup_note}} Can't make it? {{manage_url}} - {{from_name}}. Reply STOP to opt out.",
  },
  {
    key: 'call-15-min',
    name: 'Starting soon, 15 minutes before',
    blurb: 'A last nudge right before it starts, so they are ready.',
    trigger: 'before', offset_min: 15,
    subject: 'Starting in 15 minutes: your {{meeting}} with {{business_name}}',
    body_html: [
      'Hi {{first_name|there}},',
      'Your {{meeting}} with {{business_name}} starts in about 15 minutes, at {{time_tz}}.',
      'Where: {{location|We will reach out to you.}}',
      '{{phone_note}}',
      'See you in a few,\n{{sign_off}}',
    ].join('\n\n'),
    sms_body: "Hi {{first_name|there}}, your {{meeting}} starts in about 15 minutes ({{time_tz}}). {{pickup_note}} - {{from_name}}. Reply STOP to opt out.",
  },

  // ---------------- They did not show up: get them back on the calendar, or offer a proposal by text.
  {
    key: 'noshow-same-day', group: 'no_show',
    name: 'Sorry we missed you (no-show)',
    blurb: 'Shortly after the call is marked a no-show: no guilt, a link to pick a new time, or a proposal by text instead.',
    trigger: 'no_show', offset_min: 15,
    subject: 'Sorry we missed you, {{first_name|there}}',
    body_html: [
      'Hi {{first_name|there}},',
      'We were looking forward to chatting with you at {{time}} today, but it looks like we missed each other. No worries at all, life happens!',
      'You can grab a new time that works better with the button below, or here: {{rebook_url}}',
      'Prefer not to hop on a call? Just reply to this email (or reply PROPOSAL to our text) and we will send you a proposal so you can look it over on your own time.',
      'Talk soon,\n{{sign_off}}',
    ].join('\n\n'),
    sms_body: "Hi {{first_name|there}}, sorry we missed you today! Pick a new time here: {{rebook_url}} Or reply PROPOSAL and we will text you a proposal instead. - {{from_name}}. Reply STOP to opt out.",
  },
  {
    key: 'noshow-1-day', group: 'no_show',
    name: 'Still want to chat? (no-show, next day)',
    blurb: 'A friendly second try the next day, with both options again.',
    trigger: 'no_show', offset_min: 1440,
    subject: 'Still want to chat, {{first_name|there}}?',
    body_html: [
      'Hi {{first_name|there}},',
      'Just following up since we did not get to connect yesterday. We would still love to help.',
      'Pick any open time here: {{rebook_url}}',
      'Or, if a call is hard to fit in right now, reply PROPOSAL to our text (or just reply to this email) and we will send everything over in writing.',
      'Thanks,\n{{sign_off}}',
    ].join('\n\n'),
    sms_body: "Hi {{first_name|there}}, still want to chat? Grab a time: {{rebook_url}} or reply PROPOSAL and we will text you one. - {{from_name}}. Reply STOP to opt out.",
  },
  {
    key: 'noshow-4-days', group: 'no_show',
    name: 'Last check-in (no-show, 4 days)',
    blurb: 'A last, low-pressure check-in so they know the door is open.',
    trigger: 'no_show', offset_min: 4 * 1440,
    subject: 'Should we keep your spot open?',
    body_html: [
      'Hi {{first_name|there}},',
      'We have not been able to connect yet, so this is a quick last check-in. If you are still looking, we would be happy to help.',
      'Book a time here: {{rebook_url}}',
      'Or reply PROPOSAL to our text and we will send a proposal your way. If your plans have changed, no reply needed. We wish you the best!',
      '{{sign_off}}',
    ].join('\n\n'),
    sms_body: "Hi {{first_name|there}}, last check-in. Still looking? Book here: {{rebook_url}} or reply PROPOSAL for a proposal by text. - {{from_name}}. Reply STOP to opt out.",
  },

  // ---------------- They showed up but have not booked yet: keep the conversation going.
  {
    key: 'notbooked-same-day', group: 'not_booked',
    name: 'Great chatting today (showed up, not booked)',
    blurb: 'An hour after the call: thanks, a recap link if they have a quote, and an easy way to ask questions.',
    trigger: 'not_booked', offset_min: 60,
    subject: 'Great chatting with you today, {{first_name|there}}!',
    body_html: [
      'Hi {{first_name|there}},',
      'Thank you for taking the time to chat with us today. It was great learning about your plans.',
      'Want to look it all over again? {{quote_url|Just reply to this email and we will send your proposal over.}}',
      'If any questions come up as you think it over, reply to this email or text us back. We are happy to help.',
      'Talk soon,\n{{sign_off}}',
    ].join('\n\n'),
    sms_body: "Hi {{first_name|there}}, thanks for chatting with us today! Any questions as you think it over, just text back. Want the proposal by text? Reply PROPOSAL. - {{from_name}}. Reply STOP to opt out.",
  },
  {
    key: 'notbooked-2-days', group: 'not_booked',
    name: 'Any questions? (showed up, not booked, 2 days)',
    blurb: 'Two days later: checks for open questions while the call is still fresh.',
    trigger: 'not_booked', offset_min: 2 * 1440,
    subject: 'Any questions we can answer?',
    body_html: [
      'Hi {{first_name|there}},',
      'Just checking in after our call. Did any questions come up that we can help with?',
      'Happy to hop on another quick call too: {{rebook_url}}',
      'Thanks,\n{{sign_off}}',
    ].join('\n\n'),
    sms_body: "Hi {{first_name|there}}, checking in. Any questions since our call? Just text back, or reply PROPOSAL and we will text you a proposal. - {{from_name}}. Reply STOP to opt out.",
  },
  {
    key: 'notbooked-5-days', group: 'not_booked',
    name: 'Ready to lock it in? (showed up, not booked, 5 days)',
    blurb: 'A gentle nudge that open dates do not stay open forever.',
    trigger: 'not_booked', offset_min: 5 * 1440,
    subject: 'Ready to lock in your date?',
    body_html: [
      'Hi {{first_name|there}},',
      'We would love to be part of your plans. Our calendar fills up, so if you are ready, we can lock in your date today.',
      'Just reply to this email, text us back, or call us at {{business_phone|the number on our website}}.',
      'Thanks,\n{{sign_off}}',
    ].join('\n\n'),
    sms_body: "Hi {{first_name|there}}, ready to lock in your date? Our calendar fills up, so text back and we will get you set. - {{from_name}}. Reply STOP to opt out.",
  },
  {
    key: 'notbooked-10-days', group: 'not_booked',
    name: 'Still deciding? (showed up, not booked, 10 days)',
    blurb: 'A last friendly check-in that offers a proposal or another call.',
    trigger: 'not_booked', offset_min: 10 * 1440,
    subject: 'Still deciding, {{first_name|there}}?',
    body_html: [
      'Hi {{first_name|there}},',
      'We know there is a lot to decide. If it helps, we can send an updated proposal or set up another quick call to go over anything.',
      'Book a time: {{rebook_url}}',
      'Or simply reply to this email. Either way, we are here when you are ready.',
      '{{sign_off}}',
    ].join('\n\n'),
    sms_body: "Hi {{first_name|there}}, still deciding? We can text you an updated proposal (reply PROPOSAL) or set up a quick call: {{rebook_url}} - {{from_name}}. Reply STOP to opt out.",
  },
].map((t) => Object.freeze({
  // Shared by every template: both channels, calls only. A "before" reminder that would arrive late
  // (booked too close to the call) is skipped rather than sent at once. Follow-ups after the call
  // stop once the customer books another call, and nudges to book are labelled promotional.
  channel: 'both', group: 'before', calls_only: 1,
  kind: t.trigger === 'not_booked' ? 'marketing' : 'transactional',
  skip_if_late: t.trigger === 'before' ? 1 : 0,
  skip_if_rebooked: t.trigger === 'no_show' || t.trigger === 'not_booked' ? 1 : 0,
  ...t,
}));

// How the library is grouped on the Automations screen, in order.
const GROUPS = [
  { id: 'before', name: 'Before the call or visit', desc: 'Reminders so they show up. The wording follows the booking page: a call, a tour, a consultation.' },
  { id: 'no_show', name: 'If they did not show up', desc: 'Starts when the call is marked a no-show: asks them to pick a new time, or to reply PROPOSAL for a proposal by text.' },
  { id: 'not_booked', name: 'If they showed up but have not booked yet', desc: 'Starts when the call is marked "not booked yet". Stops on its own if the call is later marked booked, or they book another call.' },
];

const byKey = (key) => TEMPLATES.find((t) => t.key === key) || null;

// Earlier wording of each template (an entry with a subject lets an unedited subject update too). A company's copy still exactly matching one of these was never
// edited, so it is upgraded to the current wording on boot (see refreshUntouchedCopies in messaging).
const PREVIOUS = {
 "call-booked": [
  {
   "subject": "You're booked, {{first_name|there}}! Talk to you {{weekday}}",
   "body_html": "Hi {{first_name|there}},\n\nThanks for booking time with us. We are looking forward to chatting with you on {{when}}.\n\nWhere: {{location|We will send the details before the call.}}\nWith: {{host|our team}}\n\nIf something comes up, you can move or cancel the call with the button below.\n\nTalk soon,\n{{sign_off}}",
   "sms_body": "Hi {{first_name|there}}, you're booked with {{business_name}} for {{weekday}} at {{time}}. We look forward to chatting with you! Need to change it? {{manage_url}} - {{from_name}}. Reply STOP to opt out."
  },
  {
   "body_html": "Hi {{first_name|there}},\n\nThanks for booking time with us. We are looking forward to chatting with you on {{when}}.\n\nWhere: {{location|We will send the details before the call.}}\nWith: {{host|our team}}\n\nIf something comes up, you can move or cancel the call with the button below.\n\nTalk soon,\n{{business_name}}",
   "sms_body": "Hi {{first_name|there}}, you're booked with {{business_name}} for {{weekday}} at {{time}}. We look forward to chatting with you! Need to change it? {{manage_url}} Reply STOP to opt out."
  }
 ],
 "call-3-days": [
  {
   "subject": "Coming up on {{weekday}}: your call with {{business_name}}",
   "body_html": "Hi {{first_name|there}},\n\nJust a heads-up that we have a call with you coming up on {{when}}.\n\nWhere: {{location|We will send the details before the call.}}\nWith: {{host|our team}}\n\nIf the day no longer works, you can pick a new time with the button below.\n\nTalk soon,\n{{sign_off}}",
   "sms_body": "Hi {{first_name|there}}, a heads-up: we are chatting with you {{weekday}} at {{time}}. Need a different time? {{manage_url}} - {{from_name}}. Reply STOP to opt out."
  },
  {
   "body_html": "Hi {{first_name|there}},\n\nJust a heads-up that we have a call with you coming up on {{when}}.\n\nWhere: {{location|We will send the details before the call.}}\nWith: {{host|our team}}\n\nIf the day no longer works, you can pick a new time with the button below.\n\nTalk soon,\n{{business_name}}",
   "sms_body": "Hi {{first_name|there}}, a heads-up from {{business_name}}: we are chatting with you {{weekday}} at {{time}}. Need a different time? {{manage_url}} Reply STOP to opt out."
  }
 ],
 "call-1-day": [
  {
   "subject": "Talk to you tomorrow, {{first_name|there}}",
   "body_html": "Hi {{first_name|there}},\n\nA quick reminder that we are chatting with you tomorrow, {{when}}.\n\nWhere: {{location|We will send the details before the call.}}\nWith: {{host|our team}}\n\nIf you have questions you would like us to cover, just reply to this email and we will come ready.\n\nSee you then,\n{{sign_off}}",
   "sms_body": "Hi {{first_name|there}}, reminder: our call is tomorrow at {{time}}. Need to change it? {{manage_url}} - {{from_name}}. Reply STOP to opt out."
  },
  {
   "body_html": "Hi {{first_name|there}},\n\nA quick reminder that we are chatting with you tomorrow, {{when}}.\n\nWhere: {{location|We will send the details before the call.}}\nWith: {{host|our team}}\n\nIf you have questions you would like us to cover, just reply to this email and we will come ready.\n\nSee you then,\n{{business_name}}",
   "sms_body": "Hi {{first_name|there}}, reminder: your call with {{business_name}} is tomorrow at {{time}}. Need to change it? {{manage_url}} Reply STOP to opt out."
  }
 ],
 "call-2-hours": [
  {
   "subject": "We are chatting with you today at {{time}}",
   "body_html": "Hi {{first_name|there}},\n\nJust a reminder that we are chatting with you today at {{time}} ({{timezone}}).\n\nWhere: {{location|We will send the details shortly.}}\nWith: {{host|our team}}\n\nRunning late or need another time? Use the button below and we will make it work.\n\nTalk soon,\n{{sign_off}}",
   "sms_body": "Hi {{first_name|there}}, we are chatting with you today at {{time}}. Talk soon! - {{from_name}}. Reply STOP to opt out."
  },
  {
   "body_html": "Hi {{first_name|there}},\n\nJust a reminder that we are chatting with you today at {{time}} ({{timezone}}).\n\nWhere: {{location|We will send the details shortly.}}\nWith: {{host|our team}}\n\nRunning late or need another time? Use the button below and we will make it work.\n\nTalk soon,\n{{business_name}}",
   "sms_body": "Hi {{first_name|there}}, {{business_name}} here. We are chatting with you today at {{time}}. Talk soon! Reply STOP to opt out."
  }
 ],
 "call-15-min": [
  {
   "subject": "We will be with you in 15 minutes",
   "body_html": "Hi {{first_name|there}},\n\nWe will be chatting with you in about 15 minutes, at {{time}}.\n\nWhere: {{location|We will reach out to you.}}\n\nTalk in a few,\n{{sign_off}}",
   "sms_body": "Hi {{first_name|there}}, we will be chatting with you in about 15 minutes ({{time}}). Talk soon! - {{from_name}}. Reply STOP to opt out."
  },
  {
   "body_html": "Hi {{first_name|there}},\n\nWe will be chatting with you in about 15 minutes, at {{time}}.\n\nWhere: {{location|We will reach out to you.}}\n\nTalk in a few,\n{{host|Our team}}\n{{business_name}}",
   "sms_body": "Hi {{first_name|there}}, we will be chatting with you in about 15 minutes ({{time}}). Talk soon! - {{business_name}}. Reply STOP to opt out."
  }
 ],
 "noshow-same-day": [
  {
   "body_html": "Hi {{first_name|there}},\n\nWe were looking forward to chatting with you at {{time}} today, but it looks like we missed each other. No worries at all, life happens!\n\nYou can grab a new time that works better with the button below, or here: {{rebook_url}}\n\nPrefer not to hop on a call? Just reply to this email (or reply PROPOSAL to our text) and we will send you a proposal so you can look it over on your own time.\n\nTalk soon,\n{{business_name}}",
   "sms_body": "Hi {{first_name|there}}, sorry we missed you today! Pick a new time here: {{rebook_url}} Or reply PROPOSAL and we will text you a proposal instead. - {{business_name}}. Reply STOP to opt out."
  }
 ],
 "noshow-1-day": [
  {
   "body_html": "Hi {{first_name|there}},\n\nJust following up since we did not get to connect yesterday. We would still love to help.\n\nPick any open time here: {{rebook_url}}\n\nOr, if a call is hard to fit in right now, reply PROPOSAL to our text (or just reply to this email) and we will send everything over in writing.\n\nThanks,\n{{business_name}}",
   "sms_body": "Hi {{first_name|there}}, {{business_name}} here. Still want to chat? Grab a time: {{rebook_url}} or reply PROPOSAL and we will text you one. Reply STOP to opt out."
  }
 ],
 "noshow-4-days": [
  {
   "body_html": "Hi {{first_name|there}},\n\nWe have not been able to connect yet, so this is a quick last check-in. If you are still looking, we would be happy to help.\n\nBook a time here: {{rebook_url}}\n\nOr reply PROPOSAL to our text and we will send a proposal your way. If your plans have changed, no reply needed. We wish you the best!\n\n{{business_name}}",
   "sms_body": "Hi {{first_name|there}}, last check-in from {{business_name}}. Still looking? Book here: {{rebook_url}} or reply PROPOSAL for a proposal by text. Reply STOP to opt out."
  }
 ],
 "notbooked-same-day": [
  {
   "body_html": "Hi {{first_name|there}},\n\nThank you for taking the time to chat with us today. It was great learning about your plans.\n\nWant to look it all over again? {{quote_url|Just reply to this email and we will send your proposal over.}}\n\nIf any questions come up as you think it over, reply to this email or text us back. We are happy to help.\n\nTalk soon,\n{{host|Our team}}\n{{business_name}}",
   "sms_body": "Hi {{first_name|there}}, thanks for chatting with {{business_name}} today! Any questions as you think it over, just text us back. Want the proposal by text? Reply PROPOSAL. Reply STOP to opt out."
  }
 ],
 "notbooked-2-days": [
  {
   "body_html": "Hi {{first_name|there}},\n\nJust checking in after our call. Did any questions come up that we can help with?\n\nHappy to hop on another quick call too: {{rebook_url}}\n\nThanks,\n{{business_name}}",
   "sms_body": "Hi {{first_name|there}}, {{business_name}} checking in. Any questions since our call? Just text back, or reply PROPOSAL and we will text you a proposal. Reply STOP to opt out."
  }
 ],
 "notbooked-5-days": [
  {
   "body_html": "Hi {{first_name|there}},\n\nWe would love to be part of your plans. Our calendar fills up, so if you are ready, we can lock in your date today.\n\nJust reply to this email, text us back, or call us at {{business_phone|the number on our website}}.\n\nThanks,\n{{business_name}}",
   "sms_body": "Hi {{first_name|there}}, ready to lock in your date with {{business_name}}? Our calendar fills up, so text us back and we will get you set. Reply STOP to opt out."
  }
 ],
 "notbooked-10-days": [
  {
   "body_html": "Hi {{first_name|there}},\n\nWe know there is a lot to decide. If it helps, we can send an updated proposal or set up another quick call to go over anything.\n\nBook a time: {{rebook_url}}\n\nOr simply reply to this email. Either way, we are here when you are ready.\n\n{{business_name}}",
   "sms_body": "Hi {{first_name|there}}, still deciding? {{business_name}} can text you an updated proposal (reply PROPOSAL) or set up a quick call: {{rebook_url}} Reply STOP to opt out."
  }
 ]
};

module.exports = { TEMPLATES, GROUPS, PREVIOUS, byKey };
