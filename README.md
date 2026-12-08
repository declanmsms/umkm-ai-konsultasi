# UMKM.AI: free consultation landing page

The landing page for Meta ads. Visitors fill in a short form, pick a free time from your Google Calendar, and get a confirmed Google Meet booking.

```
index.html               The landing page (static: host it anywhere)
apps-script/Code.gs      The booking backend (Google Apps Script)
apps-script/appsscript.json
```

## How it works

1. The visitor enters their name, business name, email and (optionally) what they want help with.
2. They click **Booking Konsultasi Gratis** and see a calendar. Only times that are free in your Google Calendar can be picked: weekdays 10:00–18:00 WIB, 30-minute meetings starting on the hour (10:00 … 17:00) so every meeting has a 30-minute grace period, 30 minutes of buffer around your existing events, at least 12 hours' notice.
3. They click **Konfirmasi Jadwal**. The backend then:
   - checks the slot again, with a lock, so two people can't book the same time
   - creates the event in your calendar with a **Google Meet link** and adds the visitor as a guest, so **Google emails them the Calendar invite**
   - also invites everyone listed in the `ALWAYS_INVITE` script property (e.g. Dad) to every booking. They get the invite with the lead's details in the description. The visitor can't see the other guests.
   - sends them a branded **confirmation email** with the Meet link
   - emails **you** a "Booking baru" alert with their details and the ad source (utm/fbclid)
   - adds a row to a Google Sheet, if you set `SHEET_ID`

Until you connect the backend, the page runs in **demo mode** with sample times. A yellow bar at the top shows this.

## Setup (about 10 minutes)

Do this while signed in to **your own Google account**. Bookings go on your calendar, and only times that are free in your calendar are offered.

### 1. Create the Apps Script project
1. Go to <https://script.google.com> → **New project**. Name it `UMKM.AI Booking`.
2. Replace the contents of `Code.gs` with `apps-script/Code.gs`.
3. Open **Project Settings** (gear icon), tick **Show "appsscript.json" manifest file in editor**, then replace that file's contents with `apps-script/appsscript.json`. This turns on the Google Calendar API advanced service.
4. In **Project Settings → Script Properties**, click **Add script property**. Set the name to `ALWAYS_INVITE` and the value to Dad's email. For more than one person, separate the emails with commas. This keeps the address out of the public GitHub repo.
5. Adjust `CONFIG` at the top of `Code.gs` if needed: working hours, days, slot length, holidays in `BLOCKED_DATES`, WhatsApp number, `NOTIFY_EMAIL`, `SHEET_ID`.

### 2. Authorize and test
1. In the function dropdown pick **testSetup** → **Run**.
2. Approve the permissions: Calendar, send email as you, Sheets. Google shows "unverified app" because it's your own script. Click **Advanced → Go to UMKM.AI Booking**.
3. The log should list Dad's email under "Always invited", followed by the available slots.

### 3. Deploy as a web app
1. **Deploy → New deployment →** type **Web app**.
2. *Execute as:* **Me**. *Who has access:* **Anyone**.
3. **Deploy**, then copy the **Web app URL** (it ends in `/exec`).

> When you later change `Code.gs`, use **Deploy → Manage deployments → Edit → Version: New version**. That keeps the same URL.

### 4. Connect the page
At the bottom of `index.html`, in the `CONFIG` block:

```js
API_URL: 'https://script.google.com/macros/s/XXXX/exec',
META_PIXEL_ID: '123456789012345',  // optional: tracks Lead + Schedule events
```

### 5. Host the page
`index.html` is a single static file. Options:
- Put it on the existing site, e.g. `https://umkm.ai/konsultasi` (best for ad trust and domain verification)
- Or use Netlify / Vercel / Cloudflare Pages / GitHub Pages: drag and drop the folder

Then use that URL as the destination of the Meta ad. Add UTM tags so the source shows up in your booking alerts, for example:
`https://umkm.ai/konsultasi?utm_source=meta&utm_campaign=konsultasi-gratis`

### 6. Do a real test booking
Book a slot with your own email and check that:
- the event appears in your calendar with a Meet link
- the invite and the confirmation email arrive
- Dad receives the Calendar invite too
- the slot disappears from the page

## Meta ads tracking
If `META_PIXEL_ID` is set, the page fires:
- `PageView` when the page loads
- `Lead` when the form step is completed
- `Schedule` when a booking is confirmed. Use this as the conversion event to optimize for.

## Limits to know
- Gmail sends about 100 emails a day from a free account (1,500 on Workspace). Each booking sends 2.
- The times shown and the emails are always in WIB (Asia/Jakarta).
