# EESA Portal — Event Registration, PayU Payments & QR Gate Pass System

Official web portal for the **Electrical & Electronics Student Association (EESA)**, **School of Electrical & Communication Sciences, JSPM University Pune**.

Built to handle high-concurrency college event registrations, online **PayU India** payments, digital **QR entry passes**, a **Volunteer Gate Scanner**, and an **Executive Admin Control Console**.

---

## Features

### 1. Public Student Portal (`/`)
- **Heraldic Institutional Design:** Responsive JSPM University / EESA theme with clean navigation and mobile menu.
- **Events Hub & Live Registration:** Filter active events by category (`Technical`, `Cultural`, `Workshop`, `Hackathon`, `Competition`, and `Past Events`).
- **Online Payments (PayU India):** Integrated PayU payment gateway with server-side callback verification.
- **Digital QR Entry Passes (`Find My Pass`):** Students can retrieve and present their generated QR pass anytime.
- **Foundations, About & Initiatives Sections:** Showcases EESA's academic tracks, hackathons, hardware labs, and department details.

### 2. Volunteer Gate Scanner Portal (`/volunteer`)
- Dedicated mobile-first portal for entry-gate volunteers.
- Credential-based volunteer authentication.
- Live camera QR code scanning via `html5-qrcode` for fast pass verification and attendee check-in.

### 3. Executive Admin Control Console (`ADMIN_PATH`, default `/eesa-portal-2026`)
- Protected committee admin dashboard backed by persistent SQLite sessions.
- Event & registration management, payment records, and financial tracking.
- **Excel / Spreadsheet Export** (`xlsx`) and one-click **SQLite Database Backup** (`/api/admin/backup-db`).
- Direct links to the Volunteer Scanner and Public Portal.

---

## Tech Stack

- **Backend:** Node.js, Express 5, `express-session`, `multer`
- **Database:** SQLite (`better-sqlite3`) configured for high concurrency (`WAL` mode, 64 MB page cache, 256 MB mmap I/O, busy timeout)
- **Payments:** PayU India (`PAYU_ENV=prod` / sandbox)
- **QR & Exports:** `qrcode` (server-side QR generation), `html5-qrcode` (gate scanning), `xlsx` (reports)
- **Frontend:** Vanilla HTML5, CSS3, JavaScript (Google Fonts: `Inter`, `Playfair Display`, `Plus Jakarta Sans`, `JetBrains Mono`)

---

## Project Structure

```text
EESA-Fersher-Website/
├── server.js               # Main Express server, DB init, sessions, PayU, QR & API routes
├── migrate.js              # Database migration helper script
├── package.json            # Dependencies & start script
├── .env.example            # Environment variable template
├── eesa.db                 # SQLite database (auto-created / persisted)
├── public/
│   ├── index.html          # Main public EESA portal
│   ├── style.css
│   ├── script.js
│   ├── volunteer.html      # Mobile QR gate pass scanner
│   ├── volunteer.css
│   ├── volunteer.js
│   ├── html5-qrcode.min.js # Client-side QR scanner library
│   └── *.png               # Branding logos & favicon
└── private_admin/
    ├── admin.html          # Executive admin control console
    ├── admin.css
    └── admin.js
```

---

## Local Setup

### 1. Install Dependencies
```bash
npm install
```

### 2. Configure Environment Variables
Copy `.env.example` to `.env` and fill in your credentials:

```bash
cp .env.example .env
```

Key variables:

| Variable | Description |
|---|---|
| `PORT` | Server port (default: `3000`) |
| `PAYU_MERCHANT_KEY` | PayU India merchant key |
| `PAYU_MERCHANT_SALT` | PayU India merchant salt |
| `PAYU_ENV` | `prod` for live payments (or test environment) |
| `BASE_URL` | Optional HTTPS public domain for PayU callbacks |
| `ADMIN_USERNAME` | Admin console login username |
| `ADMIN_PASSWORD` | Strong admin password |
| `SESSION_SECRET` | Strong random secret for Express sessions |
| `REGISTRATION_FEE_PAISE` | Registration fee in paise |
| `ADMIN_PATH` | Custom admin route path (default: `/eesa-portal-2026`) |
| `DB_PATH` | Optional persistent SQLite path (use `/var/data/eesa.db` on Render) |

> **Security Note:** Never commit `.env` or real `eesa.db` backups containing attendee data to public repositories.

### 3. Run the Server
```bash
npm start
```

- **Public Portal:** `http://localhost:3000`
- **Volunteer Scanner:** `http://localhost:3000/volunteer`
- **Admin Console:** `http://localhost:3000/eesa-portal-2026` *(or your configured `ADMIN_PATH`)*

---

## Production Deployment (Render)

1. Connect the repository as a **Web Service** on Render (`npm install` / `npm start`).
2. Attach a **Persistent Disk** (e.g., 1 GB mounted at `/var/data`) because Render's default filesystem is ephemeral.
3. Set `DB_PATH=/var/data/eesa.db` and `BASE_URL=https://yourdomain.com` in Render Environment Variables.
4. Set real `PAYU_MERCHANT_KEY`, `PAYU_MERCHANT_SALT`, `ADMIN_PASSWORD`, and `SESSION_SECRET`.

---

## Security & Performance Highlights
- Security headers (`X-Content-Type-Options`, `X-Frame-Options`, `X-XSS-Protection`, `Referrer-Policy`).
- Trust-proxy enabled for HTTPS reverse proxies / load balancers.
- Campus NAT Wi-Fi-friendly rate limiting for concurrent registrations and pass lookups.
- Persistent SQLite session store with automatic expiry cleanup.
- Strict payload size limits (`100kb` JSON / form body).

---

## License
Built for the **Electrical & Electronics Student Association (EESA), JSPM University Pune**.
