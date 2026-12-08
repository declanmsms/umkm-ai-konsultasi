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

    const meetLink = getMeetLink_(event);
    cache.put('b:' + email, '1', 600);

    const title = CONFIG.EVENT_TITLE.replace('{business}', business);
    const calLink = addToCalendarLink_(title, start, end, meetLink,
      'Konsultasi gratis UMKM.AI (30 menit).' + (meetLink ? '\nGoogle Meet: ' + meetLink : ''));

    sendGuestEmail_({ name, business, email, start, end, meetLink, calLink });
    notifyOwner_({ name, business, email, topics, question, start, end, meetLink, attrText, calLink });
    logToSheet_([new Date(), start, name, business, email, topics.join(', '), question, meetLink, attrText]);

    return { ok: true, start: start.toISOString(), end: end.toISOString(), meetLink: meetLink };
  } finally {
    lock.releaseLock();
  }
}

function getMeetLink_(event) {
  let ev = event;
  // Meet creation is usually instant, but can briefly be "pending".
  for (let i = 0; i < 8; i++) {
    const link = ev.hangoutLink || (((ev.conferenceData || {}).entryPoints || []).find(p => p.entryPointType === 'video') || {}).uri;
    if (link) return link;
    Utilities.sleep(1000);
    ev = Calendar.Events.get(CONFIG.CALENDAR_ID, event.id);
  }
  return '';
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
  const when = fmtDate_(b.start) + ', ' + fmtTime_(b.start) + '–' + fmtTime_(b.end) + ' WIB';
  const meet = b.meetLink
    ? '<a href="' + esc_(b.meetLink) + '" style="display:inline-block;background:#8A9A2E;color:#fff;text-decoration:none;font-weight:700;padding:12px 22px;border-radius:10px">Gabung Google Meet</a>'
    : '<p>Link Google Meet ada di undangan Google Calendar yang kami kirim terpisah.</p>';
  const addCal = '<p style="margin:14px 0 0"><a href="' + esc_(b.calLink) + '" style="color:#6F7D22;font-weight:700">+ Tambahkan ke Google Calendar</a></p>';

  const html =
    '<div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:0 auto;color:#2A3042">' +
    '<div style="background:#434D67;color:#fff;padding:20px 24px;border-radius:14px 14px 0 0">' +
    '<div style="font-size:20px;font-weight:700">Jadwal konsultasi Anda terkonfirmasi</div></div>' +
    '<div style="border:1px solid #E3E6EC;border-top:0;padding:24px;border-radius:0 0 14px 14px">' +
    '<p>Halo ' + esc_(b.name) + ',</p>' +
    '<p>Terima kasih telah booking konsultasi gratis bersama UMKM.AI untuk <b>' + esc_(b.business) + '</b>. Berikut detailnya:</p>' +
    '<table style="width:100%;background:#F7F8FA;border-radius:10px;padding:12px;font-size:15px;margin:12px 0 18px">' +
    '<tr><td style="color:#6B7388;width:90px">Waktu</td><td><b>' + esc_(when) + '</b></td></tr>' +
    '<tr><td style="color:#6B7388">Durasi</td><td>' + CONFIG.SLOT_MINUTES + ' menit</td></tr>' +
    '<tr><td style="color:#6B7388">Tempat</td><td>Google Meet (online)</td></tr>' +
    (b.meetLink ? '<tr><td style="color:#6B7388;vertical-align:top">Link Meet</td><td><a href="' + esc_(b.meetLink) + '" style="color:#6F7D22;font-weight:700;word-break:break-all">' + esc_(b.meetLink) + '</a></td></tr>' : '') +
    '</table>' +
    meet + addCal +
    '<p style="margin-top:22px"><b>Agar diskusi maksimal</b>, siapkan gambaran singkat produk/jasa Anda, siapa pelanggan Anda, dan tantangan terbesar bisnis Anda saat ini.</p>' +
    '<p>Undangan Google Calendar juga sudah kami kirim ke email ini. Perlu mengatur ulang jadwal? Balas email ini atau chat WhatsApp <a href="https://wa.me/' + CONFIG.WHATSAPP + '">' + CONFIG.WHATSAPP_DISPLAY + '</a>.</p>' +
    '<p>Sampai jumpa!<br><b>Tim UMKM.AI</b><br><span style="color:#6B7388;font-size:13px">UMKM.AI by PT AI Indonesia · umkm.ai</span></p>' +
    '</div></div>';

  const text = 'Halo ' + b.name + ',\n\nJadwal konsultasi gratis UMKM.AI untuk ' + b.business + ' terkonfirmasi.\n' +
    'Waktu: ' + when + '\nGoogle Meet: ' + (b.meetLink || 'lihat undangan Google Calendar') +
    '\nTambahkan ke Google Calendar: ' + b.calLink +
    '\n\nPerlu mengatur ulang? Balas email ini atau WhatsApp ' + CONFIG.WHATSAPP_DISPLAY + '.\n\nTim UMKM.AI';

  MailApp.sendEmail({
    to: b.email,
    subject: 'Terkonfirmasi: Konsultasi Gratis UMKM.AI — ' + fmtDate_(b.start) + ' ' + fmtTime_(b.start) + ' WIB',
    body: text,
    htmlBody: html,
    name: CONFIG.HOST_NAME,
  });
}

function notifyOwner_(b) {
  const to = CONFIG.NOTIFY_EMAIL || Session.getEffectiveUser().getEmail();
  if (!to) return;
  const when = fmtDate_(b.start) + ', ' + fmtTime_(b.start) + '–' + fmtTime_(b.end) + ' WIB';
  const rows = [
    ['Nama', esc_(b.name)],
    ['Usaha', esc_(b.business)],
    ['Email', '<a href="mailto:' + esc_(b.email) + '">' + esc_(b.email) + '</a>'],
    ['Waktu', '<b>' + esc_(when) + '</b>'],
    ['Ingin ditingkatkan', esc_(b.topics.join(', ') || '-')],
    ['Catatan', esc_(b.question || '-')],
    ['Meet', b.meetLink ? '<a href="' + esc_(b.meetLink) + '">' + esc_(b.meetLink.replace('https://', '')) + '</a>' : '-'],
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
