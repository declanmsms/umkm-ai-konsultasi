/**
 * UMKM.AI — Free consultation booking backend (Google Apps Script web app)
 *
 *   GET  ?action=slots  -> { ok, timezone, slots: [ISO start times] }
 *   POST {action:'book', name, business, email, topics, question, start, attribution}
 *        -> { ok, start, end, meetLink }
 *
 * Booking creates a Google Calendar event on CALENDAR_ID with a Google Meet link,
 * adds the visitor as a guest (Google emails them the Calendar invite), sends a
 * branded confirmation email with the Meet link, and notifies the owner.
 *
 * Requires the "Google Calendar API" advanced service (see appsscript.json).
 */

const CONFIG = {
  CALENDAR_ID: 'primary',          // or a specific calendar's ID
  TZ: 'Asia/Jakarta',
  TZ_OFFSET_MIN: 7 * 60,           // WIB = UTC+7, no daylight saving

  WORK_DAYS: [1, 2, 3, 4, 5],      // 0=Sun … 6=Sat
  WORK_START: '10:00',             // WIB
  WORK_END: '18:00',               // WIB; a meeting plus its grace period must end by then
  SLOT_MINUTES: 30,                // meeting length
  BUFFER_MINUTES: 30,              // grace period after each meeting, and free gap kept before/after existing events
  MIN_NOTICE_HOURS: 12,            // earliest bookable time from now
  DAYS_AHEAD: 21,                  // how far ahead visitors can book
  BLOCKED_DATES: [],               // e.g. ['2026-12-25', '2027-01-01'] (holidays)

  HOST_NAME: 'UMKM.AI',
  EVENT_TITLE: 'Konsultasi Gratis UMKM.AI × {business}',
  WHATSAPP: '62816913649',
  WHATSAPP_DISPLAY: '0816 913 649',
  NOTIFY_EMAIL: '',                // where "new booking" alerts go; empty = the script owner
  // Emails invited to EVERY booking (e.g. Dad). Kept out of this public file:
  // set them in Project Settings → Script Properties → ALWAYS_INVITE (comma-separated).
  ALWAYS_INVITE_PROPERTY: 'ALWAYS_INVITE',
  SHEET_ID: '',                    // optional: Google Sheet ID to log every booking
};

/* ============================ HTTP ============================ */

function doGet(e) {
  const action = (e && e.parameter && e.parameter.action) || '';
  try {
    if (action === 'slots') return json_({ ok: true, timezone: CONFIG.TZ, slots: getSlots_() });
    return json_({ ok: true, service: 'umkm-ai-booking' });
  } catch (err) {
    console.error(err);
    return json_({ ok: false, error: 'server_error' });
  }
}

function doPost(e) {
  let data;
  try {
    data = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  } catch (err) {
    return json_({ ok: false, error: 'bad_json' });
  }
  try {
    if (data.action === 'book') return json_(book_(data));
    return json_({ ok: false, error: 'unknown_action' });
  } catch (err) {
    console.error(err);
    return json_({ ok: false, error: 'server_error' });
  }
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

/* ========================= Availability ========================= */

function getSlots_() {
  const now = Date.now();
  const off = CONFIG.TZ_OFFSET_MIN * 60000;
  const slotMs = CONFIG.SLOT_MINUTES * 60000;
  const bufMs = CONFIG.BUFFER_MINUTES * 60000;
  const stepMs = slotMs + bufMs;                           // 30 min meeting + 30 min grace = hourly slots
  const earliest = now + CONFIG.MIN_NOTICE_HOURS * 3600000;
  const rangeEnd = now + (CONFIG.DAYS_AHEAD + 1) * 86400000;
  const busy = getBusy_(new Date(now), new Date(rangeEnd));
  const [sh, sm] = CONFIG.WORK_START.split(':').map(Number);
  const [eh, em] = CONFIG.WORK_END.split(':').map(Number);

  const slots = [];
  for (let i = 0; i <= CONFIG.DAYS_AHEAD; i++) {
    const local = new Date(now + off + i * 86400000);       // "wall clock" date in WIB
    const y = local.getUTCFullYear(), m = local.getUTCMonth(), d = local.getUTCDate();
    if (CONFIG.WORK_DAYS.indexOf(local.getUTCDay()) === -1) continue;
    const key = y + '-' + pad_(m + 1) + '-' + pad_(d);
    if (CONFIG.BLOCKED_DATES.indexOf(key) !== -1) continue;

    const dayStart = Date.UTC(y, m, d, sh, sm) - off;
    const dayEnd = Date.UTC(y, m, d, eh, em) - off;
    for (let t = dayStart; t + stepMs <= dayEnd; t += stepMs) {
      if (t < earliest) continue;
      const clash = busy.some(b => t < b.end + bufMs && t + slotMs > b.start - bufMs);
      if (!clash) slots.push(new Date(t).toISOString());
    }
  }
  return slots;
}

function getBusy_(from, to) {
  const res = Calendar.Freebusy.query({
    timeMin: from.toISOString(),
    timeMax: to.toISOString(),
    timeZone: CONFIG.TZ,
    items: [{ id: CONFIG.CALENDAR_ID }],
  });
  const cals = res.calendars || {};
  const cal = cals[CONFIG.CALENDAR_ID] || cals[Object.keys(cals)[0]] || { busy: [] };
  return (cal.busy || []).map(b => ({ start: new Date(b.start).getTime(), end: new Date(b.end).getTime() }));
}

function pad_(n) { return (n < 10 ? '0' : '') + n; }

/* ============================ Booking ============================ */

function book_(data) {
  // Honeypot: bots fill the hidden "website" field. Pretend success, do nothing.
  if (data.website) return { ok: true, start: data.start, end: data.start, meetLink: '' };

  const name = clean_(data.name, 80);
  const business = clean_(data.business, 100);
  const email = clean_(data.email, 120).toLowerCase();
  const question = clean_(data.question, 600);
  const topics = (Array.isArray(data.topics) ? data.topics : []).slice(0, 10).map(t => clean_(t, 40)).filter(Boolean);
  const attribution = data.attribution && typeof data.attribution === 'object' ? data.attribution : {};

  if (name.length < 2 || business.length < 2 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
    return { ok: false, error: 'invalid' };
  }
  const start = new Date(data.start);
  if (isNaN(start)) return { ok: false, error: 'invalid' };

  // Light abuse guard: one booking per email per 10 minutes.
  const cache = CacheService.getScriptCache();
  if (cache.get('b:' + email)) return { ok: false, error: 'too_many' };

  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    // Re-check against live availability so the slot is valid and still free.
    if (getSlots_().indexOf(start.toISOString()) === -1) return { ok: false, error: 'slot_taken' };

    const end = new Date(start.getTime() + CONFIG.SLOT_MINUTES * 60000);
    const attrText = Object.keys(attribution).slice(0, 6)
      .map(k => clean_(k, 20) + ': ' + clean_(String(attribution[k]), 200)).join('\n');

    const description = [
      'Konsultasi gratis UMKM.AI (30 menit, Google Meet).',
      '',
      'Nama: ' + name,
      'Usaha: ' + business,
      'Email: ' + email,
      topics.length ? 'Ingin ditingkatkan: ' + topics.join(', ') : '',
      question ? 'Catatan: ' + question : '',
      '',
      'Perlu mengatur ulang jadwal? Balas email ini atau WhatsApp ' + CONFIG.WHATSAPP_DISPLAY + ' (https://wa.me/' + CONFIG.WHATSAPP + ').',
      attrText ? '\n— Sumber —\n' + attrText : '',
    ].filter(l => l !== null).join('\n');

    const event = Calendar.Events.insert({
      summary: CONFIG.EVENT_TITLE.replace('{business}', business),
      description: description,
      start: { dateTime: start.toISOString(), timeZone: CONFIG.TZ },
      end: { dateTime: end.toISOString(), timeZone: CONFIG.TZ },
      attendees: [{ email: email, displayName: name }].concat(
        alwaysInvite_().filter(e => e !== email).map(e => ({ email: e }))
      ),
      conferenceData: {
        createRequest: { requestId: Utilities.getUuid(), conferenceSolutionKey: { type: 'hangoutsMeet' } },
      },
      reminders: { useDefault: false, overrides: [{ method: 'email', minutes: 24 * 60 }, { method: 'popup', minutes: 15 }] },
      guestsCanInviteOthers: false,
      guestsCanSeeOtherGuests: false,
    }, CONFIG.CALENDAR_ID, { conferenceDataVersion: 1, sendUpdates: 'all' }); // sendUpdates -> Google emails the invite

    const meet = getMeet_(event);
    const meetLink = meet.link || '';
    cache.put('b:' + email, '1', 600);

    const title = CONFIG.EVENT_TITLE.replace('{business}', business);
    const calLink = addToCalendarLink_(title, start, end, meetLink,
      'Konsultasi gratis UMKM.AI (30 menit).' + (meetLink ? '\nGoogle Meet: ' + meetLink : ''));

    sendGuestEmail_({ name, business, email, start, end, title, meet, calLink });
    notifyOwner_({ name, business, email, topics, question, start, end, meetLink, meet, attrText, calLink });
    logToSheet_([new Date(), start, name, business, email, topics.join(', '), question, meetLink, attrText]);

    return { ok: true, start: start.toISOString(), end: end.toISOString(), meetLink: meetLink };
  } finally {
    lock.releaseLock();
  }
}

/** Waits for Google Meet to be ready and returns its join details. */
function getMeet_(event) {
  let ev = event;
  // Meet creation is usually instant, but can briefly be "pending".
  for (let i = 0; i < 8; i++) {
    const eps = (ev.conferenceData || {}).entryPoints || [];
    const video = eps.find(p => p.entryPointType === 'video') || {};
    const link = ev.hangoutLink || video.uri;
    if (link) {
      return {
        link: link,
        code: video.meetingCode || (ev.conferenceData || {}).conferenceId || link.split('/').pop(),
      };
    }
    Utilities.sleep(1000);
    ev = Calendar.Events.get(CONFIG.CALENDAR_ID, event.id);
  }
  return {};
}

/** Google Calendar "add event" link that works for anyone with a Google account. */
function addToCalendarLink_(title, start, end, location, details) {
  const f = d => Utilities.formatDate(d, 'UTC', "yyyyMMdd'T'HHmmss'Z'");
  return 'https://calendar.google.com/calendar/render?action=TEMPLATE' +
    '&text=' + encodeURIComponent(title) +
    '&dates=' + f(start) + '/' + f(end) +
    '&ctz=' + encodeURIComponent(CONFIG.TZ) +
    '&details=' + encodeURIComponent(details || '') +
    '&location=' + encodeURIComponent(location || '');
}

function alwaysInvite_() {
  const raw = PropertiesService.getScriptProperties().getProperty(CONFIG.ALWAYS_INVITE_PROPERTY) || '';
  return raw.split(',').map(s => s.trim().toLowerCase()).filter(s => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s));
}

function clean_(v, max) {
  return String(v == null ? '' : v).replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, max);
}

/* ============================= Email ============================= */

function fmtDate_(d) {
  const days = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];
  const months = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
  const l = new Date(d.getTime() + CONFIG.TZ_OFFSET_MIN * 60000);
  return days[l.getUTCDay()] + ', ' + l.getUTCDate() + ' ' + months[l.getUTCMonth()] + ' ' + l.getUTCFullYear();
}
function fmtTime_(d) { return Utilities.formatDate(d, CONFIG.TZ, 'HH:mm'); }
function esc_(s) { return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

function sendGuestEmail_(b) {
  const m = b.meet || {};
  const date = fmtDate_(b.start);
  const time = fmtTime_(b.start) + ' - ' + fmtTime_(b.end) + ' WIB';
  const when = date + ', ' + time;
  const shareText = shareText_(b.title, when, m);
  const waShare = 'https://wa.me/?text=' + encodeURIComponent(shareText);
  const mailShare = 'mailto:?subject=' + encodeURIComponent(b.title + ' — ' + when) + '&body=' + encodeURIComponent(shareText);
  const outlook = outlookLink_(b.title, b.start, b.end, m.link, 'Konsultasi gratis UMKM.AI.' + (m.link ? '\nGoogle Meet: ' + m.link : ''));

  const F = 'font-family:Arial,Helvetica,sans-serif;';
  const label = t => '<div style="' + F + 'font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:#8A90A2;font-weight:700;margin:0 0 6px">' + t + '</div>';
  const btn = (href, text, bg, color, border) => '<a href="' + esc_(href) + '" style="' + F + 'display:inline-block;background:' + bg + ';color:' + color +
    ';text-decoration:none;font-weight:700;font-size:14px;padding:11px 16px;border-radius:10px;margin:0 6px 8px 0;border:1px solid ' + (border || bg) + '">' + text + '</a>';
  const row = (k, v) => '<tr><td style="' + F + 'color:#8A90A2;font-size:13px;padding:5px 14px 5px 0;white-space:nowrap;vertical-align:top">' + k +
    '</td><td style="' + F + 'font-size:14px;color:#1F2433;padding:5px 0">' + v + '</td></tr>';

  const meetCard = m.link
    ? '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F4F6EA;border:1px solid #DDE3BF;border-radius:14px;margin:0 0 18px"><tr><td style="padding:20px 22px">' +
        label('Google Meet') +
        '<a href="' + esc_(m.link) + '" style="' + F + 'display:block;background:#8A9A2E;color:#fff;text-align:center;text-decoration:none;font-weight:700;font-size:16px;padding:14px 18px;border-radius:11px;margin:4px 0 16px">Gabung Google Meet</a>' +
        '<table role="presentation" cellpadding="0" cellspacing="0">' +
          row('Link', '<a href="' + esc_(m.link) + '" style="color:#5E6B1C;font-weight:700;word-break:break-all">' + esc_(m.link.replace('https://', '')) + '</a>') +
          (m.code ? row('Kode meeting', '<b style="letter-spacing:.04em">' + esc_(m.code) + '</b>') : '') +
        '</table>' +
      '</td></tr></table>'
    : '<p style="' + F + 'font-size:14px">Link Google Meet ada di undangan Google Calendar yang kami kirim terpisah.</p>';

  const shareCard = m.link
    ? '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #E3E6EC;border-radius:14px;margin:0 0 18px"><tr><td style="padding:18px 22px">' +
        label('Bagikan ke tim Anda') +
        '<p style="' + F + 'font-size:14px;color:#4A5165;margin:0 0 12px">Ingin mengajak rekan atau partner bisnis? Teruskan detail meeting ini:</p>' +
        btn(waShare, 'Bagikan via WhatsApp', '#25D366', '#fff') +
        btn(mailShare, 'Bagikan via Email', '#fff', '#1F2433', '#D5D9E2') +
        '<div style="' + F + 'background:#F7F8FA;border-radius:10px;padding:12px 14px;margin-top:6px;font-size:13px;color:#4A5165;line-height:1.55;white-space:pre-line">' + esc_(shareText) + '</div>' +
      '</td></tr></table>'
    : '';

  const calCard =
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #E3E6EC;border-radius:14px;margin:0 0 18px"><tr><td style="padding:18px 22px">' +
      label('Simpan ke kalender') +
      btn(b.calLink, 'Google Calendar', '#434D67', '#fff') +
      btn(outlook, 'Outlook', '#fff', '#1F2433', '#D5D9E2') +
      '<p style="' + F + 'font-size:12.5px;color:#8A90A2;margin:4px 0 0">Pakai Apple Calendar? Buka lampiran <b>konsultasi-umkm-ai.ics</b>. Undangan Google Calendar juga sudah kami kirim ke email ini.</p>' +
    '</td></tr></table>';

  const html =
    '<div style="background:#EEF0F4;padding:24px 12px">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:580px;margin:0 auto;background:#fff;border-radius:18px;overflow:hidden">' +
    // Header
    '<tr><td style="background:#141826;padding:22px 26px">' +
      '<img src="https://umkm.ai/images/live/umkmai-logo4.png" alt="UMKM.AI" height="28" style="display:block;height:28px;border:0">' +
    '</td></tr>' +
    '<tr><td style="background:#141826;padding:4px 26px 26px">' +
      '<div style="' + F + 'display:inline-block;background:rgba(138,154,46,.18);color:#C9D67A;font-size:12px;font-weight:700;padding:5px 10px;border-radius:999px">&#10003; Booking terkonfirmasi</div>' +
      '<div style="' + F + 'color:#fff;font-size:24px;font-weight:700;line-height:1.3;margin:12px 0 4px">Sampai jumpa di Google Meet, ' + esc_(b.name.split(' ')[0]) + '!</div>' +
      '<div style="' + F + 'color:#AEB4C6;font-size:14px">Konsultasi gratis untuk <b style="color:#fff">' + esc_(b.business) + '</b></div>' +
    '</td></tr>' +
    // Body
    '<tr><td style="padding:24px 26px 8px">' +
      // When
      '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #E3E6EC;border-radius:14px;margin:0 0 18px"><tr><td style="padding:18px 22px">' +
        label('Jadwal') +
        '<div style="' + F + 'font-size:18px;font-weight:700;color:#1F2433">' + esc_(date) + '</div>' +
        '<div style="' + F + 'font-size:22px;font-weight:700;color:#6F7D22;margin:2px 0 10px">' + esc_(time) + '</div>' +
        '<table role="presentation" cellpadding="0" cellspacing="0">' +
          row('Durasi', CONFIG.SLOT_MINUTES + ' menit') +
          row('Topik', esc_(b.title)) +
          row('Tempat', 'Online via Google Meet') +
        '</table>' +
      '</td></tr></table>' +
      meetCard + shareCard + calCard +
      // Prep
      '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 18px"><tr><td style="padding:0 2px">' +
        label('Persiapan singkat') +
        '<ul style="' + F + 'font-size:14px;color:#4A5165;line-height:1.7;margin:0;padding-left:18px">' +
          '<li>Gambaran produk/jasa dan siapa pelanggan Anda</li>' +
          '<li>Tantangan terbesar bisnis Anda saat ini</li>' +
          '<li>Gabung 5 menit lebih awal; gunakan Chrome atau aplikasi Google Meet</li>' +
        '</ul>' +
      '</td></tr></table>' +
      '<p style="' + F + 'font-size:14px;color:#4A5165;line-height:1.6">Perlu mengatur ulang jadwal? Balas email ini atau chat WhatsApp <a href="https://wa.me/' + CONFIG.WHATSAPP + '" style="color:#5E6B1C;font-weight:700">' + CONFIG.WHATSAPP_DISPLAY + '</a>.</p>' +
      '<p style="' + F + 'font-size:14px;color:#1F2433;margin:18px 0 6px">Salam,<br><b>Tim UMKM.AI</b></p>' +
    '</td></tr>' +
    '<tr><td style="' + F + 'background:#F7F8FA;padding:16px 26px;font-size:12px;color:#8A90A2">UMKM.AI by PT AI Indonesia · <a href="https://umkm.ai" style="color:#8A90A2">umkm.ai</a></td></tr>' +
    '</table></div>';

  const text = 'Halo ' + b.name + ',\n\nBooking konsultasi gratis UMKM.AI untuk ' + b.business + ' terkonfirmasi.\n\n' +
    shareText +
    '\n\nSimpan ke Google Calendar: ' + b.calLink +
    '\n\nPerlu mengatur ulang? Balas email ini atau WhatsApp ' + CONFIG.WHATSAPP_DISPLAY + '.\n\nSalam,\nTim UMKM.AI';

  MailApp.sendEmail({
    to: b.email,
    subject: 'Terkonfirmasi: Konsultasi Gratis UMKM.AI — ' + date + ', ' + time,
    body: text,
    htmlBody: html,
    name: CONFIG.HOST_NAME,
    attachments: [icsBlob_(b.title, b.start, b.end, m.link, shareText)],
  });
}

/** Plain-text meeting details a guest can forward to colleagues. */
function shareText_(title, when, m) {
  return [
    title,
    when,
    '',
    m.link ? 'Gabung Google Meet: ' + m.link : 'Google Meet: lihat undangan Google Calendar',
    m.code ? 'Kode meeting: ' + m.code : '',
  ].filter((l, i) => l || i === 2).join('\n');
}

function outlookLink_(title, start, end, location, body) {
  return 'https://outlook.live.com/calendar/0/deeplink/compose?path=%2Fcalendar%2Faction%2Fcompose&rru=addevent' +
    '&subject=' + encodeURIComponent(title) +
    '&startdt=' + encodeURIComponent(start.toISOString()) +
    '&enddt=' + encodeURIComponent(end.toISOString()) +
    '&location=' + encodeURIComponent(location || 'Google Meet') +
    '&body=' + encodeURIComponent(body || '');
}

function icsBlob_(title, start, end, location, description) {
  const f = d => Utilities.formatDate(d, 'UTC', "yyyyMMdd'T'HHmmss'Z'");
  const e = s => String(s || '').replace(/\\/g, '\\\\').replace(/;/g, '\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
  const ics = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//UMKM.AI//Booking//ID', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    'UID:' + Utilities.getUuid() + '@umkm.ai',
    'DTSTAMP:' + f(new Date()),
    'DTSTART:' + f(start),
    'DTEND:' + f(end),
    'SUMMARY:' + e(title),
    'LOCATION:' + e(location || 'Google Meet'),
    location ? 'URL:' + location : '',
    'DESCRIPTION:' + e(description),
    'BEGIN:VALARM', 'TRIGGER:-PT15M', 'ACTION:DISPLAY', 'DESCRIPTION:' + e(title), 'END:VALARM',
    'END:VEVENT', 'END:VCALENDAR',
  ].filter(Boolean).join('\r\n');
  return Utilities.newBlob(ics, 'text/calendar', 'konsultasi-umkm-ai.ics');
}

function notifyOwner_(b) {
  const to = CONFIG.NOTIFY_EMAIL || Session.getEffectiveUser().getEmail();
  if (!to) return;
  const when = fmtDate_(b.start) + ', ' + fmtTime_(b.start) + ' - ' + fmtTime_(b.end) + ' WIB';
  const rows = [
    ['Nama', esc_(b.name)],
    ['Usaha', esc_(b.business)],
    ['Email', '<a href="mailto:' + esc_(b.email) + '">' + esc_(b.email) + '</a>'],
    ['Waktu', '<b>' + esc_(when) + '</b>'],
    ['Ingin ditingkatkan', esc_(b.topics.join(', ') || '-')],
    ['Catatan', esc_(b.question || '-')],
    ['Meet', b.meetLink ? '<a href="' + esc_(b.meetLink) + '">' + esc_(b.meetLink.replace('https://', '')) + '</a>' : '-'],
    ['Kode meeting', esc_((b.meet || {}).code || '-')],
  ];
  if (b.attrText) rows.push(['Sumber iklan', esc_(b.attrText).replace(/\n/g, '<br>')]);

  const btn = (href, label, bg) => '<a href="' + esc_(href) + '" style="display:inline-block;background:' + bg +
    ';color:#fff;text-decoration:none;font-weight:700;padding:11px 18px;border-radius:10px;margin:0 8px 8px 0">' + label + '</a>';

  const html =
    '<div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;color:#2A3042">' +
    '<table style="width:100%;font-size:15px;border-collapse:collapse;margin-bottom:18px">' +
    rows.map(r => '<tr><td style="color:#6B7388;padding:6px 12px 6px 0;vertical-align:top;white-space:nowrap">' + r[0] +
      '</td><td style="padding:6px 0">' + r[1] + '</td></tr>').join('') +
    '</table>' +
    btn(b.calLink, 'Add to calendar', '#8A9A2E') +
    (b.meetLink ? btn(b.meetLink, 'Join Google Meet', '#434D67') : '') +
    '</div>';

  const text = [
    'Nama: ' + b.name,
    'Usaha: ' + b.business,
    'Email: ' + b.email,
    'Waktu: ' + when,
    'Ingin ditingkatkan: ' + (b.topics.join(', ') || '-'),
    'Catatan: ' + (b.question || '-'),
    'Meet: ' + (b.meetLink || '-'),
    'Add to calendar: ' + b.calLink,
    b.attrText ? '\nSumber iklan:\n' + b.attrText : '',
  ].join('\n');

  MailApp.sendEmail({
    to: to,
    replyTo: b.email,
    subject: 'Booking baru: ' + b.business + ' — ' + fmtDate_(b.start) + ' ' + fmtTime_(b.start) + ' WIB',
    body: text,
    htmlBody: html,
    name: 'UMKM.AI Booking',
  });
}

function logToSheet_(row) {
  if (!CONFIG.SHEET_ID) return;
  try {
    const sh = SpreadsheetApp.openById(CONFIG.SHEET_ID).getSheets()[0];
    if (sh.getLastRow() === 0) sh.appendRow(['Dibuat', 'Jadwal', 'Nama', 'Usaha', 'Email', 'Topik', 'Catatan', 'Meet', 'Sumber']);
    sh.appendRow(row);
  } catch (err) {
    console.error('Sheet log failed', err);
  }
}

/* ============== Run once from the editor to authorize & test ============== */

function testSetup() {
  const slots = getSlots_();
  console.log('Always invited: ' + (alwaysInvite_().join(', ') || '(none — set the ALWAYS_INVITE script property)'));
  console.log('Available slots: ' + slots.length);
  console.log(slots.slice(0, 5).join('\n'));
}

/* ============================ Reminders ============================ */

/**
 * Run from the editor (or a time-driven trigger): emails a styled reminder to every
 * guest of a booking that starts within the next REMINDER_HOURS hours.
 */
const REMINDER_HOURS = 3;
function sendReminders() {
  const now = new Date();
  const until = new Date(now.getTime() + REMINDER_HOURS * 3600000);
  const res = Calendar.Events.list(CONFIG.CALENDAR_ID, {
    timeMin: now.toISOString(), timeMax: until.toISOString(), singleEvents: true, orderBy: 'startTime',
  });
  const skip = alwaysInvite_();
  let sent = 0;
  (res.items || []).filter(ev => (ev.summary || '').indexOf('Konsultasi Gratis UMKM.AI') === 0).forEach(ev => {
    const start = new Date(ev.start.dateTime), end = new Date(ev.end.dateTime);
    const nameMatch = /Nama: (.+)/.exec(ev.description || '');
    const meet = getMeet_(ev);
    (ev.attendees || []).filter(a => !a.self && !a.organizer && skip.indexOf((a.email || '').toLowerCase()) === -1 && a.responseStatus !== 'declined')
      .forEach(a => {
        sendReminderEmail_({ email: a.email, name: nameMatch ? nameMatch[1].trim() : (a.displayName || ''), start, end, meet });
        console.log('Reminder sent to ' + a.email + ' for ' + fmtDate_(start) + ' ' + fmtTime_(start));
        sent++;
      });
  });
  console.log('Reminders sent: ' + sent);
}

function sendReminderEmail_(b) {
  const m = b.meet || {};
  const F = 'font-family:Arial,Helvetica,sans-serif;';
  const date = fmtDate_(b.start);
  const time = fmtTime_(b.start) + ' - ' + fmtTime_(b.end) + ' WIB';
  const first = (b.name || '').split(' ')[0] || 'Bapak/Ibu';
  const label = t => '<div style="' + F + 'font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:#8A90A2;font-weight:700;margin:0 0 6px">' + t + '</div>';
  const row = (k, v) => '<tr><td style="' + F + 'color:#8A90A2;font-size:13px;padding:5px 14px 5px 0;white-space:nowrap;vertical-align:top">' + k +
    '</td><td style="' + F + 'font-size:14px;color:#1F2433;padding:5px 0">' + v + '</td></tr>';
  const card = (inner, bg, border) => '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:' + (bg || '#fff') +
    ';border:1px solid ' + (border || '#E3E6EC') + ';border-radius:14px;margin:0 0 18px"><tr><td style="padding:18px 22px">' + inner + '</td></tr></table>';

  const html =
    '<div style="background:#EEF0F4;padding:24px 12px">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:580px;margin:0 auto;background:#fff;border-radius:18px;overflow:hidden">' +
    '<tr><td style="background:#141826;padding:22px 26px">' +
      '<img src="https://umkm.ai/images/live/umkmai-logo4.png" alt="UMKM.AI" height="28" style="display:block;height:28px;border:0">' +
    '</td></tr>' +
    '<tr><td style="background:#141826;padding:4px 26px 26px">' +
      '<div style="' + F + 'display:inline-block;background:rgba(245,166,35,.18);color:#F5C26B;font-size:12px;font-weight:700;padding:5px 10px;border-radius:999px">&#9200; Pengingat konsultasi</div>' +
      '<div style="' + F + 'color:#fff;font-size:24px;font-weight:700;line-height:1.3;margin:12px 0 4px">Konsultasi Anda dimulai sebentar lagi, ' + esc_(first) + '!</div>' +
      '<div style="' + F + 'color:#AEB4C6;font-size:14px">Hari ini, ' + esc_(time) + '</div>' +
    '</td></tr>' +
    '<tr><td style="padding:24px 26px 8px">' +
      card(label('Jadwal') +
        '<div style="' + F + 'font-size:18px;font-weight:700;color:#1F2433">' + esc_(date) + '</div>' +
        '<div style="' + F + 'font-size:22px;font-weight:700;color:#6F7D22;margin:2px 0 10px">' + esc_(time) + '</div>' +
        '<table role="presentation" cellpadding="0" cellspacing="0">' + row('Durasi', CONFIG.SLOT_MINUTES + ' menit') + row('Tempat', 'Online via Google Meet') + '</table>') +
      (m.link ? card(label('Google Meet') +
        '<a href="' + esc_(m.link) + '" style="' + F + 'display:block;background:#8A9A2E;color:#fff;text-align:center;text-decoration:none;font-weight:700;font-size:16px;padding:14px 18px;border-radius:11px;margin:4px 0 16px">Gabung Google Meet</a>' +
        '<table role="presentation" cellpadding="0" cellspacing="0">' +
          row('Link', '<a href="' + esc_(m.link) + '" style="color:#5E6B1C;font-weight:700;word-break:break-all">' + esc_(m.link.replace('https://', '')) + '</a>') +
          (m.code ? row('Kode meeting', '<b style="letter-spacing:.04em">' + esc_(m.code) + '</b>') : '') +
        '</table>', '#F4F6EA', '#DDE3BF') : '') +
      card('<div style="' + F + 'font-size:15px;font-weight:700;color:#9A3412;margin:0 0 6px">&#9888;&#65039; Mohon hadir tepat waktu</div>' +
        '<div style="' + F + 'font-size:14px;color:#7C2D12;line-height:1.6">Keterlambatan lebih dari <b>10 menit</b> akan kami anggap sebagai <b>tidak hadir (no-show)</b>, dan sesi akan dibatalkan.</div>',
        '#FFF7ED', '#FED7AA') +
      '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 18px"><tr><td style="padding:0 2px">' +
        label('Sebelum bergabung') +
        '<ul style="' + F + 'font-size:14px;color:#4A5165;line-height:1.7;margin:0;padding-left:18px">' +
          '<li>Gabung 5 menit lebih awal</li>' +
          '<li>Pastikan kamera, mikrofon, dan koneksi internet berjalan baik</li>' +
          '<li>Gunakan Chrome di laptop, atau aplikasi Google Meet di HP</li>' +
        '</ul>' +
      '</td></tr></table>' +
      '<p style="' + F + 'font-size:14px;color:#4A5165;line-height:1.6">Berhalangan hadir atau perlu mengatur ulang jadwal? Kabari kami sesegera mungkin dengan membalas email ini atau chat WhatsApp <a href="https://wa.me/' + CONFIG.WHATSAPP + '" style="color:#5E6B1C;font-weight:700">' + CONFIG.WHATSAPP_DISPLAY + '</a>.</p>' +
      '<p style="' + F + 'font-size:14px;color:#1F2433;margin:18px 0 6px">Sampai jumpa di Google Meet!<br><br>Salam,<br><b>Tim UMKM.AI</b></p>' +
    '</td></tr>' +
    '<tr><td style="' + F + 'background:#F7F8FA;padding:16px 26px;font-size:12px;color:#8A90A2">UMKM.AI by PT AI Indonesia · <a href="https://umkm.ai" style="color:#8A90A2">umkm.ai</a></td></tr>' +
    '</table></div>';

  const text = 'Halo ' + (b.name || '') + ',\n\nSesi konsultasi gratis Anda bersama UMKM.AI akan segera dimulai:\n\n' +
    'Tanggal: ' + date + '\nWaktu: ' + time + '\nTempat: Google Meet' + (m.link ? '\nLink: ' + m.link : '') +
    '\n\nMohon hadir tepat waktu. Keterlambatan lebih dari 10 menit akan kami anggap sebagai tidak hadir (no-show), dan sesi akan dibatalkan.' +
    '\n\nBerhalangan hadir? Balas email ini atau WhatsApp ' + CONFIG.WHATSAPP_DISPLAY + '.\n\nSampai jumpa di Google Meet!\nTim UMKM.AI';

  MailApp.sendEmail({
    to: b.email,
    subject: 'Pengingat: Konsultasi UMKM.AI Hari Ini, Pukul ' + time,
    body: text,
    htmlBody: html,
    name: CONFIG.HOST_NAME,
  });
}
