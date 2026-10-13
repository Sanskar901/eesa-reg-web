const express = require("express");
const path = require("path");
const fs = require("fs");
const Database = require("better-sqlite3");
const QRCode = require("qrcode");

const QR_OPTIONS = {
    errorCorrectionLevel: "M",
    margin: 1,
    width: 240,
    color: {
        dark: "#0F172A",
        light: "#FFFFFF"
    }
};

function generatePassQRCode(data) {
    return QRCode.toDataURL(data, QR_OPTIONS);
}

const crypto = require("crypto");
const session = require("express-session");
const multer = require("multer");
const XLSX = require("xlsx");
require("dotenv").config();

const app = express();

// Trust reverse proxy (Essential for Render / HTTPS load balancers)
app.set("trust proxy", 1);

// Security Headers Middleware
app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "SAMEORIGIN");
    res.setHeader("X-XSS-Protection", "1; mode=block");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    next();
});

app.use(express.json({
    limit: "100kb",
    verify: (req, res, buf) => {
        req.rawBody = buf;
    }
}));

app.use(express.urlencoded({
    extended: true,
    limit: "100kb"
}));

// ========================================
// RATE LIMITING UTILITIES
// ========================================

function createRateLimiter({ windowMs = 15 * 60 * 1000, maxRequests = 20, message = "Too many requests. Please try again later." } = {}) {
    const clients = new Map();

    setInterval(() => {
        const now = Date.now();
        for (const [ip, entry] of clients.entries()) {
            if (now > entry.resetTime) {
                clients.delete(ip);
            }
        }
    }, 5 * 60 * 1000).unref();

    return (req, res, next) => {
        const ip = req.ip || req.headers["x-forwarded-for"] || req.socket.remoteAddress || "unknown";
        const now = Date.now();
        const entry = clients.get(ip);

        if (!entry || now > entry.resetTime) {
            clients.set(ip, { count: 1, resetTime: now + windowMs });
            return next();
        }

        entry.count += 1;
        if (entry.count > maxRequests) {
            const retryAfterSec = Math.max(1, Math.ceil((entry.resetTime - now) / 1000));
            res.setHeader("Retry-After", retryAfterSec);
            return res.status(429).json({
                error: message,
                message: message,
                retryAfter: retryAfterSec
            });
        }

        next();
    };
}

const createOrderLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    maxRequests: 500, // Campus NAT Wi-Fi friendly for 1000+ simultaneous students
    message: "High traffic limit reached. Please wait a moment and try again."
});

const findPassLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    maxRequests: 600, // Campus NAT Wi-Fi friendly for 1000+ simultaneous students
    message: "High traffic limit reached. Please wait a moment and try again."
});

// ========================================
// DATABASE INITIALIZATION & HIGH-CONCURRENCY OPTIMIZATIONS
// ========================================

const DB_PATH = process.env.DB_PATH
    ? path.resolve(process.env.DB_PATH)
    : path.join(__dirname, "eesa.db");

const dbDir = path.dirname(DB_PATH);
if (!fs.existsSync(dbDir)) {
    fs.mkdirSync(dbDir, { recursive: true });
}

const db = new Database(DB_PATH);

// High-concurrency database optimizations for 1000+ simultaneous users:
db.pragma("journal_mode = WAL");
db.pragma("busy_timeout = 8000");
db.pragma("synchronous = NORMAL"); // 10x write speed boost, 100% crash-safe in WAL mode
db.pragma("cache_size = -64000"); // 64MB in-memory SQLite page cache
db.pragma("mmap_size = 268435456"); // 256MB memory-mapped I/O for 0-latency reads
db.pragma("temp_store = MEMORY"); // Keep sorting and temporary indexes in RAM

// ========================================
// PERSISTENT SQLITE SESSION STORE
// ========================================

class SQLiteSessionStore extends session.Store {
    constructor() {
        super();
        db.exec(`
            CREATE TABLE IF NOT EXISTS sessions (
                sid TEXT PRIMARY KEY,
                sess TEXT NOT NULL,
                expired INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_sessions_expired ON sessions(expired);
        `);
    }

    get(sid, callback) {
        try {
            const row = db.prepare("SELECT sess FROM sessions WHERE sid = ? AND expired > ?").get(sid, Date.now());
            if (!row) return callback(null, null);
            callback(null, JSON.parse(row.sess));
        } catch (err) {
            callback(err);
        }
    }

    set(sid, sess, callback) {
        try {
            const maxAge = (sess.cookie && sess.cookie.maxAge) || (7 * 24 * 60 * 60 * 1000);
            const expired = Date.now() + maxAge;
            db.prepare(`
                INSERT INTO sessions (sid, sess, expired)
                VALUES (?, ?, ?)
                ON CONFLICT(sid) DO UPDATE SET sess = excluded.sess, expired = excluded.expired
            `).run(sid, JSON.stringify(sess), expired);
            if (callback) callback(null);
        } catch (err) {
            if (callback) callback(err);
        }
    }

    destroy(sid, callback) {
        try {
            db.prepare("DELETE FROM sessions WHERE sid = ?").run(sid);
            if (callback) callback(null);
        } catch (err) {
            if (callback) callback(err);
        }
    }
}

app.use(session({
    name: "eesa_admin_session",
    secret: process.env.SESSION_SECRET || "eesa_super_secret_session_key",
    store: new SQLiteSessionStore(),
    resave: false,
    saveUninitialized: false,
    proxy: true,
    cookie: {
        httpOnly: true,
        sameSite: "lax",
        secure: "auto", // Works on both HTTP (localhost) and HTTPS (Render proxy)
        maxAge: 7 * 24 * 60 * 60 * 1000 // 7-day session persistence
    }
}));

app.use(express.static(path.join(__dirname, "public"), {
    maxAge: "1d",
    etag: true,
    lastModified: true
}));

const PORT = parseInt(process.env.PORT, 10) || 3000;
const ADMIN_PATH = (process.env.ADMIN_PATH || "/eesa-portal-2026").trim();

// Explicitly block standard admin paths to prevent discovery
app.use((req, res, next) => {
    if (
        req.path === "/admin" ||
        req.path === "/admin.html" ||
        req.path === "/admin.js" ||
        req.path === "/admin.css" ||
        req.path.startsWith("/admin/")
    ) {
        return res.status(404).send("404 Not Found");
    }
    next();
});

// Serve Admin Panel strictly at secret ADMIN_PATH from protected directory
app.get([ADMIN_PATH, ADMIN_PATH + "/"], (req, res) => {
    res.sendFile(path.join(__dirname, "private_admin", "admin.html"));
});

app.get(["/eesa-admin.css", `${ADMIN_PATH}/admin.css`], (req, res) => {
    res.setHeader("Content-Type", "text/css");
    res.sendFile(path.join(__dirname, "private_admin", "admin.css"));
});

app.get(["/eesa-admin.js", `${ADMIN_PATH}/admin.js`], (req, res) => {
    res.setHeader("Content-Type", "application/javascript");
    res.sendFile(path.join(__dirname, "private_admin", "admin.js"));
});

// Serve Volunteer Scanner Portal
app.get(["/volunteer", "/volunteer/", "/gate", "/scanner"], (req, res) => {
    res.sendFile(path.join(__dirname, "public", "volunteer.html"));
});

// Redirect legacy demo routes to homepage
app.get(["/payu-demo", "/payu-demo/", "/demo/payu"], (req, res) => {
    res.redirect("/");
});

// 1. Events Table
db.exec(`
    CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        slug TEXT UNIQUE NOT NULL,
        title TEXT NOT NULL,
        tagline TEXT,
        category TEXT NOT NULL DEFAULT 'Technical',
        description TEXT NOT NULL,
        date TEXT NOT NULL,
        time TEXT,
        venue TEXT NOT NULL,
        fee_paise INTEGER NOT NULL DEFAULT 0,
        banner_url TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        restrict_eligibility INTEGER DEFAULT 1,
        rules TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
`);

// 2. Event-Specific Eligible Students Table
db.exec(`
    CREATE TABLE IF NOT EXISTS event_eligible_students (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id INTEGER NOT NULL,
        college_id TEXT NOT NULL,
        uploaded_at TEXT DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(event_id, college_id)
    );
`);

// 3. Registrations Table
db.exec(`
    CREATE TABLE IF NOT EXISTS registrations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id INTEGER DEFAULT 1,
        registration_id TEXT UNIQUE,
        qr_number TEXT UNIQUE,
        qr_token TEXT UNIQUE,
        name TEXT NOT NULL,
        email TEXT,
        college_id TEXT NOT NULL,
        department TEXT NOT NULL,
        academic_year TEXT NOT NULL,
        mobile TEXT NOT NULL,
        razorpay_order_id TEXT UNIQUE,
        razorpay_payment_id TEXT UNIQUE,
        utr_number TEXT,
        payment_vpa TEXT,
        payment_bank TEXT,
        payment_amount INTEGER,
        payment_currency TEXT,
        payment_method TEXT,
        payment_status TEXT NOT NULL DEFAULT 'pending',
        checked_in INTEGER DEFAULT 0,
        checked_in_at TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        paid_at TEXT
    );
`);

// Safe migrations if tables were previously created without these columns
try { db.exec("ALTER TABLE registrations ADD COLUMN event_id INTEGER DEFAULT 1;"); } catch (e) {}
try { db.exec("ALTER TABLE registrations ADD COLUMN email TEXT;"); } catch (e) {}
try { db.exec("ALTER TABLE registrations ADD COLUMN checked_in INTEGER DEFAULT 0;"); } catch (e) {}
try { db.exec("ALTER TABLE registrations ADD COLUMN checked_in_at TEXT;"); } catch (e) {}
try { db.exec("ALTER TABLE registrations ADD COLUMN utr_number TEXT;"); } catch (e) {}
try { db.exec("ALTER TABLE registrations ADD COLUMN payment_vpa TEXT;"); } catch (e) {}
try { db.exec("ALTER TABLE registrations ADD COLUMN payment_bank TEXT;"); } catch (e) {}
try { db.exec("ALTER TABLE registrations ADD COLUMN checked_in_by TEXT;"); } catch (e) {}
try { db.exec("ALTER TABLE registrations ADD COLUMN payu_txnid TEXT;"); } catch (e) {}
try { db.exec("ALTER TABLE registrations ADD COLUMN payu_mihpayid TEXT;"); } catch (e) {}
try {
    db.exec("DROP INDEX IF EXISTS idx_registrations_college_id;");
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_registrations_event_college ON registrations(event_id, college_id);");
    db.exec("CREATE INDEX IF NOT EXISTS idx_registrations_payu_txnid ON registrations(payu_txnid);");
    db.exec("CREATE INDEX IF NOT EXISTS idx_registrations_email ON registrations(email);");
    db.exec("CREATE INDEX IF NOT EXISTS idx_registrations_pass_lookup ON registrations(college_id, mobile);");
    db.exec("CREATE INDEX IF NOT EXISTS idx_registrations_reg_id ON registrations(registration_id);");
    db.exec("CREATE INDEX IF NOT EXISTS idx_registrations_qr_num ON registrations(qr_number);");
    db.exec("CREATE INDEX IF NOT EXISTS idx_registrations_qr_token ON registrations(qr_token);");
    db.exec("CREATE INDEX IF NOT EXISTS idx_registrations_status ON registrations(payment_status);");
} catch (e) {}

// 4. Volunteers Table (Gate Scanner Accounts)
db.exec(`
    CREATE TABLE IF NOT EXISTS volunteers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        username TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        assigned_event_id INTEGER DEFAULT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        last_login_at TEXT
    );
`);

function normalizeCollegeId(value) {
    return String(value || "")
        .trim()
        .toUpperCase()
        .replace(/\s+/g, "");
}

function slugify(text) {
    return String(text || "")
        .toLowerCase()
        .trim()
        .replace(/[^\w\s-]/g, "")
        .replace(/[\s_-]+/g, "-")
        .replace(/^-+|-+$/g, "");
}

// Words to ignore during Excel / CSV upload so headers never get imported as student IDs
const IGNORED_HEADER_KEYWORDS = new Set([
    "COLLEGEID", "COLLEGE_ID", "COLLEGE ID",
    "STUDENTID", "STUDENT_ID", "STUDENT ID",
    "ID", "PRN", "PRNNO", "ROLLNO", "ROLL_NO",
    "NAME", "STUDENTNAME"
]);

// ========================================
// PUBLIC EVENT ENDPOINTS
// ========================================

let eventsCache = null;
let eventsCacheTime = 0;
const EVENTS_CACHE_TTL_MS = 15000; // 15 seconds in-memory cache

function invalidateEventsCache() {
    eventsCache = null;
    eventsCacheTime = 0;
}

// List all events (Optimized with RAM cache for 1000+ simultaneous visitors)
app.get("/api/events", (req, res) => {
    try {
        const now = Date.now();
        if (eventsCache && (now - eventsCacheTime < EVENTS_CACHE_TTL_MS)) {
            return res.json(eventsCache);
        }

        const events = db.prepare(`
            SELECT
                id,
                slug,
                title,
                tagline,
                category,
                description,
                date,
                time,
                venue,
                fee_paise,
                (fee_paise / 100.0) AS fee_rupees,
                banner_url,
                status,
                restrict_eligibility,
                rules,
                created_at
            FROM events
            ORDER BY 
                CASE 
                    WHEN status = 'active' THEN 1 
                    WHEN status = 'upcoming' THEN 2 
                    WHEN status = 'closed' THEN 3 
                    WHEN status = 'past' THEN 4 
                    ELSE 5 
                END ASC,
                id DESC
        `).all();

        const responsePayload = {
            success: true,
            events
        };

        eventsCache = responsePayload;
        eventsCacheTime = now;

        res.json(responsePayload);
    } catch (err) {
        console.error("Fetch events error:", err.message);
        res.status(500).json({ success: false, message: "Unable to load events." });
    }
});

// Get single event details
app.get("/api/events/:idOrSlug", (req, res) => {
    try {
        const param = req.params.idOrSlug;
        const event = db.prepare(`
            SELECT
                id,
                slug,
                title,
                tagline,
                category,
                description,
                date,
                time,
                venue,
                fee_paise,
                (fee_paise / 100.0) AS fee_rupees,
                banner_url,
                status,
                restrict_eligibility,
                rules,
                created_at
            FROM events
            WHERE id = ? OR slug = ?
        `).get(param, param);

        if (!event) {
            return res.status(404).json({ success: false, message: "Event not found." });
        }

        // Count registrations
        const regStats = db.prepare(`
            SELECT
                COUNT(*) AS totalRegistrations,
                COALESCE(SUM(CASE WHEN payment_status = 'paid' THEN 1 ELSE 0 END), 0) AS paidRegistrations
            FROM registrations
            WHERE event_id = ?
        `).get(event.id);

        res.json({
            success: true,
            event: {
                ...event,
                registrationsCount: regStats.paidRegistrations
            }
        });
    } catch (err) {
        console.error("Fetch event details error:", err.message);
        res.status(500).json({ success: false, message: "Unable to load event details." });
    }
});

// Public config endpoint
app.get("/api/config", (req, res) => {
    res.json({
        success: true,
        gateway: "payu"
    });
});

// ========================================
// EESA ADMIN AUTHENTICATION
// ========================================

function requireAdmin(req, res, next) {
    if (!req.session || req.session.isAdmin !== true) {
        return res.status(401).json({
            success: false,
            message: "Admin login required."
        });
    }
    next();
}

// IP-based Brute-Force Rate Limiting for Admin Login
const loginAttempts = new Map();

function checkLoginRateLimit(ip) {
    const now = Date.now();
    const entry = loginAttempts.get(ip);
    if (!entry) return { allowed: true };
    if (now > entry.resetAt) {
        loginAttempts.delete(ip);
        return { allowed: true };
    }
    if (entry.count >= 5) {
        const remainingMinutes = Math.max(1, Math.ceil((entry.resetAt - now) / 60000));
        return { allowed: false, remainingMinutes };
    }
    return { allowed: true };
}

function recordFailedLogin(ip) {
    const now = Date.now();
    const entry = loginAttempts.get(ip) || { count: 0, resetAt: now + 15 * 60 * 1000 };
    entry.count += 1;
    loginAttempts.set(ip, entry);
}

function clearFailedLogin(ip) {
    loginAttempts.delete(ip);
}

function safeStringCompare(a, b) {
    if (typeof a !== "string" || typeof b !== "string") return false;
    const bufA = Buffer.from(a);
    const bufB = Buffer.from(b);
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
}

app.post("/api/admin/login", (req, res, next) => {
    const { username, password } = req.body || {};
    const clientIp = req.ip || req.socket.remoteAddress || "unknown";

    const rateCheck = checkLoginRateLimit(clientIp);
    if (!rateCheck.allowed) {
        return res.status(429).json({
            success: false,
            message: `Too many failed login attempts. Access temporarily restricted. Try again in ${rateCheck.remainingMinutes} minute(s).`
        });
    }

    if (
        !process.env.ADMIN_USERNAME ||
        !process.env.ADMIN_PASSWORD ||
        !process.env.SESSION_SECRET
    ) {
        return res.status(503).json({
            success: false,
            message: "Admin credentials are not configured in .env."
        });
    }

    if (
        !safeStringCompare(username, process.env.ADMIN_USERNAME) ||
        !safeStringCompare(password, process.env.ADMIN_PASSWORD)
    ) {
        recordFailedLogin(clientIp);
        return res.status(401).json({
            success: false,
            message: "Invalid username or password."
        });
    }

    clearFailedLogin(clientIp);

    req.session.regenerate((err) => {
        if (err) return next(err);

        req.session.isAdmin = true;
        req.session.save((saveError) => {
            if (saveError) return next(saveError);
            res.json({
                success: true,
                message: "Admin login successful."
            });
        });
    });
});

app.get("/api/admin/me", requireAdmin, (req, res) => {
    res.json({ success: true, authenticated: true });
});

app.post("/api/admin/logout", requireAdmin, (req, res, next) => {
    req.session.destroy((err) => {
        if (err) return next(err);
        res.clearCookie("eesa_admin_session");
        res.json({
            success: true,
            message: "Logged out successfully."
        });
    });
});

// ========================================
// VOLUNTEER AUTHENTICATION & ACCESS CONTROL
// ========================================

function hashPassword(password) {
    const salt = crypto.randomBytes(16).toString("hex");
    const hash = crypto.scryptSync(password, salt, 64).toString("hex");
    return `${salt}:${hash}`;
}

function verifyPassword(password, storedHash) {
    if (!storedHash || typeof storedHash !== "string" || !storedHash.includes(":")) return false;
    const [salt, key] = storedHash.split(":");
    const keyBuffer = Buffer.from(key, "hex");
    const derivedKey = crypto.scryptSync(password, salt, 64);
    return crypto.timingSafeEqual(keyBuffer, derivedKey);
}

function requireVolunteer(req, res, next) {
    if (!req.session || req.session.isVolunteer !== true) {
        return res.status(401).json({
            success: false,
            authenticated: false,
            message: "Volunteer sign in required."
        });
    }
    next();
}

// IP-based Brute-Force Rate Limiting for Volunteer Login
const volunteerLoginAttempts = new Map();

function checkVolunteerLoginRateLimit(ip) {
    const now = Date.now();
    const entry = volunteerLoginAttempts.get(ip);
    if (!entry) return { allowed: true };
    if (now > entry.resetAt) {
        volunteerLoginAttempts.delete(ip);
        return { allowed: true };
    }
    if (entry.count >= 8) {
        const remainingMinutes = Math.max(1, Math.ceil((entry.resetAt - now) / 60000));
        return { allowed: false, remainingMinutes };
    }
    return { allowed: true };
}

function recordFailedVolunteerLogin(ip) {
    const now = Date.now();
    const entry = volunteerLoginAttempts.get(ip) || { count: 0, resetAt: now + 15 * 60 * 1000 };
    entry.count += 1;
    volunteerLoginAttempts.set(ip, entry);
}

function clearFailedVolunteerLogin(ip) {
    volunteerLoginAttempts.delete(ip);
}

// Volunteer Sign In
app.post("/api/volunteer/login", (req, res, next) => {
    const { username, password } = req.body || {};
    const clientIp = req.ip || req.socket.remoteAddress || "unknown";

    const rateCheck = checkVolunteerLoginRateLimit(clientIp);
    if (!rateCheck.allowed) {
        return res.status(429).json({
            success: false,
            message: `Too many failed attempts. Try again in ${rateCheck.remainingMinutes} minute(s).`
        });
    }

    if (!username || !password) {
        return res.status(400).json({
            success: false,
            message: "Username and password are required."
        });
    }

    const cleanUser = String(username).trim().toLowerCase();
    const volunteer = db.prepare("SELECT * FROM volunteers WHERE username = ?").get(cleanUser);

    if (!volunteer || !verifyPassword(String(password).trim(), volunteer.password_hash)) {
        recordFailedVolunteerLogin(clientIp);
        return res.status(401).json({
            success: false,
            message: "Invalid username or password."
        });
    }

    if (volunteer.status !== "active") {
        return res.status(403).json({
            success: false,
            message: "Your volunteer account has been deactivated by the Admin."
        });
    }

    clearFailedVolunteerLogin(clientIp);

    const nowStr = new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" });
    try {
        db.prepare("UPDATE volunteers SET last_login_at = ? WHERE id = ?").run(nowStr, volunteer.id);
    } catch (e) {}

    req.session.regenerate((err) => {
        if (err) return next(err);

        req.session.isVolunteer = true;
        req.session.volunteerId = volunteer.id;
        req.session.volunteerUsername = volunteer.username;
        req.session.volunteerName = volunteer.name;
        req.session.volunteerAssignedEvent = volunteer.assigned_event_id;

        req.session.save((saveError) => {
            if (saveError) return next(saveError);
            res.json({
                success: true,
                message: "Volunteer sign in successful.",
                volunteer: {
                    id: volunteer.id,
                    name: volunteer.name,
                    username: volunteer.username,
                    assignedEventId: volunteer.assigned_event_id
                }
            });
        });
    });
});

// Volunteer Auth Check
app.get("/api/volunteer/me", (req, res) => {
    if (!req.session || req.session.isVolunteer !== true) {
        return res.json({
            success: true,
            authenticated: false
        });
    }

    let eventTitle = null;
    if (req.session.volunteerAssignedEvent) {
        const ev = db.prepare("SELECT title FROM events WHERE id = ?").get(req.session.volunteerAssignedEvent);
        if (ev) eventTitle = ev.title;
    }

    res.json({
        success: true,
        authenticated: true,
        volunteer: {
            id: req.session.volunteerId,
            name: req.session.volunteerName || "Volunteer",
            username: req.session.volunteerUsername || "volunteer",
            assignedEventId: req.session.volunteerAssignedEvent || null,
            assignedEventTitle: eventTitle
        }
    });
});

// Volunteer Sign Out
app.post("/api/volunteer/logout", (req, res) => {
    if (req.session) {
        req.session.isVolunteer = false;
        delete req.session.isVolunteer;
        delete req.session.volunteerId;
        delete req.session.volunteerUsername;
        delete req.session.volunteerName;
        delete req.session.volunteerAssignedEvent;
        req.session.save(() => {
            res.json({
                success: true,
                message: "Logged out successfully."
            });
        });
    } else {
        res.json({
            success: true,
            message: "Logged out successfully."
        });
    }
});

// Volunteer Events List
app.get("/api/volunteer/events", requireVolunteer, (req, res) => {
    try {
        const assignedId = req.session.volunteerAssignedEvent;
        let events;
        if (assignedId) {
            events = db.prepare("SELECT id, title, date, venue, status FROM events WHERE id = ?").all(assignedId);
        } else {
            events = db.prepare("SELECT id, title, date, venue, status FROM events ORDER BY id ASC").all();
        }
        res.json({ success: true, events, assignedEventId: assignedId || null });
    } catch (err) {
        res.status(500).json({ success: false, message: "Unable to load events." });
    }
});

// Volunteer Live Gate Stats (Safe: No revenue or financial data)
app.get("/api/volunteer/stats", requireVolunteer, (req, res) => {
    try {
        const eventId = req.query.eventId ? parseInt(req.query.eventId, 10) : (req.session.volunteerAssignedEvent || null);
        let query = `
            SELECT
                COUNT(*) AS total_registered,
                COALESCE(SUM(CASE WHEN payment_status = 'paid' THEN 1 ELSE 0 END), 0) AS total_paid,
                COALESCE(SUM(CASE WHEN checked_in = 1 THEN 1 ELSE 0 END), 0) AS checked_in_count
            FROM registrations
        `;
        const params = [];
        if (eventId) {
            query += " WHERE event_id = ?";
            params.push(eventId);
        }
        const stats = db.prepare(query).get(...params);
        res.json({
            success: true,
            totalPaid: stats.total_paid,
            checkedInCount: stats.checked_in_count
        });
    } catch (e) {
        res.status(500).json({ success: false, message: "Error loading gate stats." });
    }
});

// Volunteer Gate Pass Verification (Strictly Sanitized: No Payment Details Exposed)
app.post("/api/volunteer/verify-entry", requireVolunteer, (req, res) => {
    try {
        let { code, eventId } = req.body || {};
        if (!code) {
            return res.status(400).json({
                success: false,
                message: "Please enter or scan a pass identifier (Registration ID, QR Number, or Token)."
            });
        }

        code = String(code).trim();
        let searchRegId = code;
        let searchQrNum = code;
        let searchToken = code;

        if (code.startsWith("{") && code.endsWith("}")) {
            try {
                const parsed = JSON.parse(code);
                if (parsed.registrationId) searchRegId = parsed.registrationId;
                if (parsed.qrNumber) searchQrNum = parsed.qrNumber;
                if (parsed.token) searchToken = parsed.token;
                if (parsed.eventId && !eventId) eventId = parsed.eventId;
            } catch (e) {}
        }

        // Enforce volunteer event assignment if locked to an event
        if (req.session.volunteerAssignedEvent) {
            eventId = req.session.volunteerAssignedEvent;
        }

        let studentQuery = `
            SELECT r.*, e.title AS event_title
            FROM registrations r
            LEFT JOIN events e ON e.id = r.event_id
            WHERE (
                r.registration_id = ?
                OR r.qr_number = ?
                OR r.qr_token = ?
                OR r.college_id = ?
            )
        `;
        const params = [searchRegId, searchQrNum, searchToken, normalizeCollegeId(code)];

        if (eventId) {
            studentQuery += " AND r.event_id = ?";
            params.push(parseInt(eventId, 10));
        }
        studentQuery += " ORDER BY r.checked_in ASC, r.id DESC";

        const student = db.prepare(studentQuery).get(...params);

        if (!student) {
            // Check if pass belongs to another event
            const otherEvent = db.prepare(`
                SELECT r.*, e.title AS event_title
                FROM registrations r
                LEFT JOIN events e ON e.id = r.event_id
                WHERE (
                    r.registration_id = ?
                    OR r.qr_number = ?
                    OR r.qr_token = ?
                    OR r.college_id = ?
                )
                ORDER BY r.id DESC
            `).get(searchRegId, searchQrNum, searchToken, normalizeCollegeId(code));

            if (otherEvent) {
                return res.status(400).json({
                    success: false,
                    isEventMismatch: true,
                    message: `WRONG EVENT PASS: This pass is for "${otherEvent.event_title}". Please direct attendee to that event gate.`
                });
            }

            return res.status(404).json({
                success: false,
                isNotFound: true,
                message: "PASS NOT FOUND: No registration record matches this QR Code or ID."
            });
        }

        const isUnpaid = student.payment_status !== "paid";
        const isReused = student.checked_in === 1;
        const isPreview = Boolean(req.body?.preview);

        // Sanitized student details (SAFE FOR VOLUNTEER VIEW)
        const studentDetails = {
            id: student.id,
            name: student.name,
            collegeId: student.college_id,
            department: student.department,
            academicYear: student.academic_year,
            mobile: student.mobile,
            eventTitle: student.event_title,
            registrationId: student.registration_id || "N/A",
            checkedIn: student.checked_in === 1,
            checkedInAt: student.checked_in_at,
            checkedInBy: student.checked_in_by || "Gate Staff"
        };

        if (isUnpaid) {
            return res.status(400).json({
                success: false,
                isUnpaid: true,
                message: `PAYMENT PENDING / NOT PAID. Entry is strictly forbidden.`,
                student: studentDetails
            });
        }

        if (isReused) {
            return res.status(409).json({
                success: false,
                alreadyCheckedIn: true,
                isReused: true,
                message: `PASS REUSED! Already admitted at ${student.checked_in_at}${student.checked_in_by ? ' by ' + student.checked_in_by : ''}.`,
                student: studentDetails
            });
        }

        if (isPreview) {
            return res.json({
                success: true,
                isValid: true,
                isPreview: true,
                message: `PASS VALID (Preview Mode): Ready to admit student into "${student.event_title}".`,
                student: studentDetails
            });
        }

        const checkInTime = new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" });
        const volunteerName = req.session.volunteerName || (req.session.isAdmin ? "Admin" : "Volunteer");

        const updateResult = db.prepare(`
            UPDATE registrations
            SET checked_in = 1,
                checked_in_at = ?,
                checked_in_by = ?
            WHERE id = ? AND checked_in = 0
        `).run(checkInTime, volunteerName, student.id);

        if (updateResult.changes === 0) {
            // Caught simultaneous scan race condition between two gates
            const freshRecord = db.prepare("SELECT * FROM registrations WHERE id = ?").get(student.id);
            return res.status(409).json({
                success: false,
                alreadyCheckedIn: true,
                isReused: true,
                message: `PASS ALREADY ADMITTED! Just admitted at ${freshRecord?.checked_in_at || checkInTime}${freshRecord?.checked_in_by ? ' by ' + freshRecord.checked_in_by : ' at another gate'}.`,
                student: {
                    ...studentDetails,
                    checkedIn: true,
                    checkedInAt: freshRecord?.checked_in_at || checkInTime,
                    checkedInBy: freshRecord?.checked_in_by || volunteerName
                }
            });
        }

        studentDetails.checkedIn = true;
        studentDetails.checkedInAt = checkInTime;
        studentDetails.checkedInBy = volunteerName;

        res.json({
            success: true,
            isValid: true,
            message: `PASS VALID & ENTRY APPROVED for "${student.event_title}"!`,
            student: studentDetails
        });

    } catch (error) {
        console.error("Volunteer gate verification error:", error.message);
        res.status(500).json({ success: false, message: "Error verifying gate pass." });
    }
});

// ========================================
// ADMIN VOLUNTEER ACCOUNT MANAGEMENT
// ========================================

// Get all volunteers
app.get("/api/admin/volunteers", requireAdmin, (req, res) => {
    try {
        const volunteers = db.prepare(`
            SELECT
                v.id,
                v.name,
                v.username,
                v.assigned_event_id,
                e.title AS assigned_event_title,
                v.status,
                v.created_at,
                v.last_login_at
            FROM volunteers v
            LEFT JOIN events e ON e.id = v.assigned_event_id
            ORDER BY v.id DESC
        `).all();

        res.json({ success: true, volunteers });
    } catch (err) {
        console.error("Admin list volunteers error:", err.message);
        res.status(500).json({ success: false, message: "Unable to load volunteer accounts." });
    }
});

// Create volunteer account
app.post("/api/admin/volunteers", requireAdmin, (req, res) => {
    try {
        const { name, username, password, assignedEventId } = req.body || {};

        if (!name?.trim() || !username?.trim() || !password?.trim()) {
            return res.status(400).json({
                success: false,
                message: "Volunteer full name, username, and password are required."
            });
        }

        const cleanUser = username.trim().toLowerCase();
        if (cleanUser.length < 3) {
            return res.status(400).json({
                success: false,
                message: "Username must be at least 3 characters long."
            });
        }

        if (password.trim().length < 4) {
            return res.status(400).json({
                success: false,
                message: "Password must be at least 4 characters long."
            });
        }

        const existing = db.prepare("SELECT id FROM volunteers WHERE username = ?").get(cleanUser);
        if (existing) {
            return res.status(409).json({
                success: false,
                message: "A volunteer account with this username already exists."
            });
        }

        const passwordHash = hashPassword(password.trim());
        const targetEventId = assignedEventId ? parseInt(assignedEventId, 10) : null;

        const result = db.prepare(`
            INSERT INTO volunteers (name, username, password_hash, assigned_event_id, status)
            VALUES (?, ?, ?, ?, 'active')
        `).run(name.trim(), cleanUser, passwordHash, targetEventId);

        res.json({
            success: true,
            message: "Volunteer account created successfully!",
            volunteerId: result.lastInsertRowid
        });
    } catch (err) {
        console.error("Admin create volunteer error:", err.message);
        res.status(500).json({ success: false, message: "Error creating volunteer account: " + err.message });
    }
});

// Update volunteer account
app.put("/api/admin/volunteers/:id", requireAdmin, (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const { name, status, assignedEventId, password } = req.body || {};

        const volunteer = db.prepare("SELECT * FROM volunteers WHERE id = ?").get(id);
        if (!volunteer) {
            return res.status(404).json({ success: false, message: "Volunteer account not found." });
        }

        let newHash = volunteer.password_hash;
        if (password && password.trim()) {
            if (password.trim().length < 4) {
                return res.status(400).json({ success: false, message: "Password must be at least 4 characters long." });
            }
            newHash = hashPassword(password.trim());
        }

        const newName = name?.trim() ? name.trim() : volunteer.name;
        const newStatus = status ? status : volunteer.status;
        const newEventId = assignedEventId !== undefined
            ? (assignedEventId ? parseInt(assignedEventId, 10) : null)
            : volunteer.assigned_event_id;

        db.prepare(`
            UPDATE volunteers
            SET name = ?,
                status = ?,
                assigned_event_id = ?,
                password_hash = ?
            WHERE id = ?
        `).run(newName, newStatus, newEventId, newHash, id);

        res.json({
            success: true,
            message: "Volunteer account updated successfully!"
        });
    } catch (err) {
        console.error("Admin update volunteer error:", err.message);
        res.status(500).json({ success: false, message: "Error updating volunteer account: " + err.message });
    }
});

// Delete volunteer account
app.delete("/api/admin/volunteers/:id", requireAdmin, (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        db.prepare("DELETE FROM volunteers WHERE id = ?").run(id);
        res.json({ success: true, message: "Volunteer account deleted successfully." });
    } catch (err) {
        console.error("Admin delete volunteer error:", err.message);
        res.status(500).json({ success: false, message: "Error deleting volunteer account." });
    }
});

// ========================================
// ADMIN EVENT MANAGEMENT (POST, EDIT, DELETE)
// ========================================

// Get all events with stats for admin
app.get("/api/admin/events", requireAdmin, (req, res) => {
    try {
        const events = db.prepare(`
            SELECT
                e.*,
                (e.fee_paise / 100.0) AS fee_rupees,
                COUNT(r.id) AS total_registrations,
                COALESCE(SUM(CASE WHEN r.payment_status = 'paid' THEN 1 ELSE 0 END), 0) AS paid_registrations,
                COALESCE(SUM(CASE WHEN r.checked_in = 1 THEN 1 ELSE 0 END), 0) AS checked_in_count,
                (SELECT COUNT(*) FROM event_eligible_students WHERE event_id = e.id) AS eligible_students_count
            FROM events e
            LEFT JOIN registrations r ON r.event_id = e.id
            GROUP BY e.id
            ORDER BY e.id DESC
        `).all();

        res.json({ success: true, events });
    } catch (err) {
        console.error("Admin events error:", err.message);
        res.status(500).json({ success: false, message: "Error fetching events." });
    }
});

// Create new event
app.post("/api/admin/events", requireAdmin, (req, res) => {
    try {
        const {
            title,
            tagline,
            category,
            description,
            date,
            time,
            venue,
            feeInRupees,
            status,
            restrictEligibility,
            rules
        } = req.body || {};

        if (!title?.trim() || !description?.trim() || !date?.trim() || !venue?.trim()) {
            return res.status(400).json({
                success: false,
                message: "Title, description, date, and venue are required."
            });
        }

        const feeRupeesNum = Math.max(0, parseFloat(feeInRupees) || 0);
        const feePaise = Math.round(feeRupeesNum * 100);

        let eventSlug = slugify(title);
        // Ensure slug uniqueness
        const existing = db.prepare("SELECT id FROM events WHERE slug = ?").get(eventSlug);
        if (existing) {
            eventSlug = `${eventSlug}-${Date.now().toString().slice(-4)}`;
        }

        const insert = db.prepare(`
            INSERT INTO events (
                slug, title, tagline, category, description,
                date, time, venue, fee_paise, status,
                restrict_eligibility, rules
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);

        const result = insert.run(
            eventSlug,
            title.trim(),
            tagline ? tagline.trim() : "",
            category ? category.trim() : "Technical",
            description.trim(),
            date.trim(),
            time ? time.trim() : "",
            venue.trim(),
            feePaise,
            status || "active",
            restrictEligibility ? 1 : 0,
            rules ? rules.trim() : ""
        );

        invalidateEventsCache();

        res.json({
            success: true,
            message: "Event created successfully!",
            eventId: result.lastInsertRowid
        });
    } catch (err) {
        console.error("Create event error:", err.message);
        res.status(500).json({ success: false, message: "Error creating event: " + err.message });
    }
});

// Update event
app.put("/api/admin/events/:id", requireAdmin, (req, res) => {
    try {
        const eventId = parseInt(req.params.id, 10);
        const {
            title,
            tagline,
            category,
            description,
            date,
            time,
            venue,
            feeInRupees,
            status,
            restrictEligibility,
            rules
        } = req.body || {};

        const existing = db.prepare("SELECT id FROM events WHERE id = ?").get(eventId);
        if (!existing) {
            return res.status(404).json({ success: false, message: "Event not found." });
        }

        const feeRupeesNum = Math.max(0, parseFloat(feeInRupees) || 0);
        const feePaise = Math.round(feeRupeesNum * 100);

        db.prepare(`
            UPDATE events
            SET title = ?,
                tagline = ?,
                category = ?,
                description = ?,
                date = ?,
                time = ?,
                venue = ?,
                fee_paise = ?,
                status = ?,
                restrict_eligibility = ?,
                rules = ?
            WHERE id = ?
        `).run(
            title.trim(),
            tagline ? tagline.trim() : "",
            category ? category.trim() : "Technical",
            description.trim(),
            date.trim(),
            time ? time.trim() : "",
            venue.trim(),
            feePaise,
            status || "active",
            restrictEligibility ? 1 : 0,
            rules ? rules.trim() : "",
            eventId
        );

        invalidateEventsCache();

        res.json({
            success: true,
            message: "Event updated successfully!"
        });
    } catch (err) {
        console.error("Update event error:", err.message);
        res.status(500).json({ success: false, message: "Error updating event: " + err.message });
    }
});

// Delete event (only if no paid registrations)
app.delete("/api/admin/events/:id", requireAdmin, (req, res) => {
    try {
        const eventId = parseInt(req.params.id, 10);

        const paidCount = db.prepare(`
            SELECT COUNT(*) AS count
            FROM registrations
            WHERE event_id = ? AND payment_status = 'paid'
        `).get(eventId);

        if (paidCount.count > 0) {
            return res.status(400).json({
                success: false,
                message: `Cannot delete event with ${paidCount.count} paid registration(s). Set status to 'closed' instead.`
            });
        }

        db.prepare("DELETE FROM event_eligible_students WHERE event_id = ?").run(eventId);
        db.prepare("DELETE FROM registrations WHERE event_id = ?").run(eventId);
        db.prepare("DELETE FROM events WHERE id = ?").run(eventId);

        invalidateEventsCache();

        res.json({ success: true, message: "Event deleted successfully." });
    } catch (err) {
        console.error("Delete event error:", err.message);
        res.status(500).json({ success: false, message: "Error deleting event: " + err.message });
    }
});

// ========================================
// EXCEL / CSV ELIGIBLE STUDENTS UPLOAD (PER EVENT)
// ========================================

const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024, files: 1 },
    fileFilter: (req, file, callback) => {
        const allowedExtensions = /\.(xlsx|xls|csv)$/i;
        if (!allowedExtensions.test(file.originalname)) {
            return callback(new Error("Upload an Excel (.xlsx/.xls) or CSV file."));
        }
        callback(null, true);
    }
});

app.post(
    "/api/admin/upload-students",
    requireAdmin,
    upload.single("studentFile"),
    (req, res) => {
        try {
            if (!req.file) {
                return res.status(400).json({
                    success: false,
                    message: "Please select an Excel or CSV file."
                });
            }

            const eventId = parseInt(req.body.eventId, 10) || 1;
            const event = db.prepare("SELECT id, title FROM events WHERE id = ?").get(eventId);
            if (!event) {
                return res.status(404).json({ success: false, message: "Selected event not found." });
            }

            const workbook = XLSX.read(req.file.buffer, { type: "buffer" });
            const firstSheet = workbook.Sheets[workbook.SheetNames[0]];

            if (!firstSheet) {
                return res.status(400).json({
                    success: false,
                    message: "The file contains no worksheet."
                });
            }

            const rows = XLSX.utils.sheet_to_json(firstSheet, {
                header: 1,
                defval: "",
                raw: false
            });

            if (!rows.length) {
                return res.status(400).json({
                    success: false,
                    message: "The uploaded file is empty."
                });
            }

            // Detect column header
            const firstRow = rows[0].map(value =>
                String(value).trim().toLowerCase().replace(/[\s_-]+/g, "")
            );

            const headerNames = ["collegeid", "studentid", "id", "prn", "prnno", "rollno"];
            let columnIndex = firstRow.findIndex(value => headerNames.includes(value));
            let startRow = 0;

            if (columnIndex !== -1) {
                startRow = 1;
            } else {
                columnIndex = 0;
                const topVal = String(rows[0][0] || "").trim().toUpperCase().replace(/[\s_-]+/g, "");
                if (IGNORED_HEADER_KEYWORDS.has(topVal)) {
                    startRow = 1;
                }
            }

            const rawIds = rows.slice(startRow).map(row => normalizeCollegeId(row[columnIndex]));
            const collegeIds = [
                ...new Set(
                    rawIds.filter(id =>
                        id.length > 0 &&
                        id.length <= 100 &&
                        !IGNORED_HEADER_KEYWORDS.has(id)
                    )
                )
            ];

            if (!collegeIds.length) {
                return res.status(400).json({
                    success: false,
                    message: "No valid College IDs found in the uploaded file."
                });
            }

            const insertStudent = db.prepare(`
                INSERT OR IGNORE INTO event_eligible_students (event_id, college_id)
                VALUES (?, ?)
            `);

            const importStudents = db.transaction(ids => {
                let added = 0;
                for (const id of ids) {
                    const result = insertStudent.run(eventId, id);
                    added += result.changes;
                }
                return added;
            });

            const added = importStudents(collegeIds);

            res.json({
                success: true,
                message: `Imported eligible students for "${event.title}".`,
                validIdsInFile: collegeIds.length,
                newlyAdded: added,
                alreadyExisted: collegeIds.length - added
            });

        } catch (error) {
            console.error("Student upload error:", error.message);
            res.status(400).json({
                success: false,
                message: "Unable to process file: " + error.message
            });
        }
    }
);

// Count of eligible students for an event
app.get("/api/admin/eligible-count", requireAdmin, (req, res) => {
    const eventId = req.query.eventId ? parseInt(req.query.eventId, 10) : null;
    let result;

    if (eventId) {
        result = db.prepare(`
            SELECT COUNT(*) AS total
            FROM event_eligible_students
            WHERE event_id = ?
        `).get(eventId);
    } else {
        result = db.prepare(`
            SELECT COUNT(*) AS total
            FROM event_eligible_students
        `).get();
    }

    res.json({
        success: true,
        totalEligibleStudents: result.total
    });
});

// ========================================
// ADMIN OVERVIEW & REGISTRATIONS
// ========================================

app.get("/api/admin/overview", requireAdmin, (req, res) => {
    try {
        const eventId = req.query.eventId ? parseInt(req.query.eventId, 10) : null;

        let statsQuery = `
            SELECT
                COUNT(*) AS totalRegistrations,
                COALESCE(SUM(CASE WHEN payment_status = 'paid' THEN 1 ELSE 0 END), 0) AS successfulPayments,
                COALESCE(SUM(CASE WHEN payment_status = 'pending' THEN 1 ELSE 0 END), 0) AS pendingPayments,
                COALESCE(SUM(CASE WHEN checked_in = 1 THEN 1 ELSE 0 END), 0) AS checkedInCount,
                COALESCE(SUM(CASE WHEN payment_status = 'paid' THEN payment_amount ELSE 0 END), 0) AS totalRevenuePaise
            FROM registrations
        `;
        let eligibleQuery = `SELECT COUNT(*) AS total FROM event_eligible_students`;

        let stats;
        let eligible;

        if (eventId && !Number.isNaN(eventId)) {
            statsQuery += " WHERE event_id = ?";
            eligibleQuery += " WHERE event_id = ?";
            stats = db.prepare(statsQuery).get(eventId);
            eligible = db.prepare(eligibleQuery).get(eventId);
        } else {
            stats = db.prepare(statsQuery).get();
            eligible = db.prepare(eligibleQuery).get();
        }

        const totalEvents = db.prepare("SELECT COUNT(*) AS count FROM events").get().count;

        res.json({
            success: true,
            totalRegistrations: stats.totalRegistrations,
            successfulPayments: stats.successfulPayments,
            pendingPayments: stats.pendingPayments,
            checkedInCount: stats.checkedInCount,
            totalRevenueRupees: (stats.totalRevenuePaise / 100.0).toFixed(2),
            eligibleStudents: eligible.total,
            totalEvents
        });
    } catch (error) {
        console.error("Dashboard overview error:", error.message);
        res.status(500).json({ success: false, message: "Unable to load dashboard statistics." });
    }
});

// Get registrations list (filterable by eventId and search query)
app.get("/api/admin/registrations", requireAdmin, (req, res) => {
    try {
        const search = String(req.query.search || "").trim().slice(0, 100);
        const eventId = req.query.eventId ? parseInt(req.query.eventId, 10) : null;

        let query = `
            SELECT
                r.id,
                r.event_id,
                e.title AS event_title,
                r.registration_id,
                r.name,
                r.email,
                r.college_id,
                r.department,
                r.academic_year,
                r.mobile,
                r.payu_mihpayid,
                r.payu_txnid,
                COALESCE(r.payu_mihpayid, r.razorpay_payment_id) AS payment_id,
                r.payment_amount,
                r.payment_currency,
                r.payment_method,
                r.payment_status,
                r.checked_in,
                r.checked_in_at,
                r.checked_in_by,
                r.created_at,
                r.paid_at
            FROM registrations r
            LEFT JOIN events e ON e.id = r.event_id
            WHERE (
                r.name LIKE ?
                OR COALESCE(r.email, '') LIKE ?
                OR r.college_id LIKE ?
                OR COALESCE(r.registration_id, '') LIKE ?
                OR r.mobile LIKE ?
            )
        `;

        const params = [
            `%${search}%`,
            `%${search}%`,
            `%${search}%`,
            `%${search}%`,
            `%${search}%`
        ];

        if (eventId) {
            query += " AND r.event_id = ?";
            params.push(eventId);
        }

        query += " ORDER BY r.id DESC LIMIT 500";

        const students = db.prepare(query).all(...params);

        res.json({
            success: true,
            total: students.length,
            students
        });
    } catch (error) {
        console.error("Registration list error:", error.message);
        res.status(500).json({ success: false, message: "Unable to load registrations." });
    }
});

// ========================================
// GATE SCANNER & ENTRY VERIFICATION
// ========================================

app.post("/api/admin/verify-entry", requireAdmin, (req, res) => {
    try {
        let { code, eventId } = req.body || {};
        if (!code) {
            return res.status(400).json({
                success: false,
                message: "Please enter or scan a pass identifier (Registration ID, QR Number, or Token)."
            });
        }

        code = String(code).trim();
        let searchRegId = code;
        let searchQrNum = code;
        let searchToken = code;

        if (code.startsWith("{") && code.endsWith("}")) {
            try {
                const parsed = JSON.parse(code);
                if (parsed.registrationId) searchRegId = parsed.registrationId;
                if (parsed.qrNumber) searchQrNum = parsed.qrNumber;
                if (parsed.token) searchToken = parsed.token;
                if (parsed.eventId && !eventId) eventId = parsed.eventId;
            } catch (e) {}
        }

        let studentQuery = `
            SELECT r.*, e.title AS event_title
            FROM registrations r
            LEFT JOIN events e ON e.id = r.event_id
            WHERE (
                r.registration_id = ?
                OR r.qr_number = ?
                OR r.qr_token = ?
                OR r.college_id = ?
            )
        `;
        const params = [searchRegId, searchQrNum, searchToken, normalizeCollegeId(code)];

        if (eventId) {
            studentQuery += " AND r.event_id = ?";
            params.push(parseInt(eventId, 10));
        }
        studentQuery += " ORDER BY r.checked_in ASC, r.id DESC";

        const student = db.prepare(studentQuery).get(...params);

        if (!student) {
            return res.status(404).json({
                success: false,
                isNotFound: true,
                message: "PASS NOT FOUND: No registration record matches this QR Code or ID."
            });
        }

        const isUnpaid = student.payment_status !== "paid";
        const isReused = student.checked_in === 1;
        const isPreview = Boolean(req.body?.preview);

        const studentDetails = {
            id: student.id,
            name: student.name,
            email: student.email || "N/A",
            collegeId: student.college_id,
            department: student.department,
            academicYear: student.academic_year,
            mobile: student.mobile,
            eventTitle: student.event_title,
            registrationId: student.registration_id || "N/A",
            paymentStatus: student.payment_status,
            paymentAmountRupees: student.payment_amount ? (student.payment_amount / 100).toFixed(2) : "0.00",
            paymentId: student.payu_mihpayid || student.razorpay_payment_id || "N/A",
            orderId: student.payu_txnid || student.razorpay_order_id || "N/A",
            utrNumber: student.utr_number || "N/A",
            paymentMethod: (student.payment_method || "N/A").toUpperCase(),
            checkedIn: student.checked_in === 1,
            checkedInAt: student.checked_in_at,
            paidAt: student.paid_at,
            createdAt: student.created_at
        };

        if (isUnpaid) {
            return res.status(400).json({
                success: false,
                isUnpaid: true,
                message: `PAYMENT PENDING / NOT PAID (Status: ${student.payment_status.toUpperCase()}). Entry is forbidden.`,
                student: studentDetails
            });
        }

        if (isReused) {
            return res.status(409).json({
                success: false,
                alreadyCheckedIn: true,
                isReused: true,
                message: `PASS REUSED! This pass was ALREADY admitted at ${student.checked_in_at}.`,
                student: studentDetails
            });
        }

        if (isPreview) {
            return res.json({
                success: true,
                isValid: true,
                isPreview: true,
                message: `PASS VALID (Preview Mode): Ready to admit student into "${student.event_title}".`,
                student: studentDetails
            });
        }

        const checkInTime = new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" });
        const updateResult = db.prepare(`
            UPDATE registrations
            SET checked_in = 1,
                checked_in_at = ?,
                checked_in_by = 'Administrator'
            WHERE id = ? AND checked_in = 0
        `).run(checkInTime, student.id);

        if (updateResult.changes === 0) {
            const freshRecord = db.prepare("SELECT * FROM registrations WHERE id = ?").get(student.id);
            return res.status(409).json({
                success: false,
                alreadyCheckedIn: true,
                isReused: true,
                message: `PASS REUSED! This pass was ALREADY admitted at ${freshRecord?.checked_in_at || checkInTime}${freshRecord?.checked_in_by ? ' by ' + freshRecord.checked_in_by : ' at another gate'}.`,
                student: {
                    ...studentDetails,
                    checkedIn: true,
                    checkedInAt: freshRecord?.checked_in_at || checkInTime,
                    checkedInBy: freshRecord?.checked_in_by || "Administrator"
                }
            });
        }

        studentDetails.checkedIn = true;
        studentDetails.checkedInAt = checkInTime;
        studentDetails.checkedInBy = "Administrator";

        res.json({
            success: true,
            isValid: true,
            message: `PASS VALID & ENTRY APPROVED for "${student.event_title}"!`,
            student: studentDetails
        });

    } catch (error) {
        console.error("Gate verification error:", error.message);
        res.status(500).json({ success: false, message: "Error verifying gate pass." });
    }
});

// Admin Check-in Reset
app.post("/api/admin/reset-checkin", requireAdmin, (req, res) => {
    try {
        const { id } = req.body || {};
        if (!id) {
            return res.status(400).json({ success: false, message: "Missing registration ID." });
        }

        db.prepare(`
            UPDATE registrations
            SET checked_in = 0,
                checked_in_at = NULL
            WHERE id = ?
        `).run(id);

        res.json({ success: true, message: "Check-in status reset successfully." });
    } catch (error) {
        console.error("Reset check-in error:", error.message);
        res.status(500).json({ success: false, message: "Unable to reset check-in." });
    }
});

// Database Full Backup Download (One-Click Backup)
app.get("/api/admin/backup-db", requireAdmin, (req, res) => {
    try {
        if (!fs.existsSync(DB_PATH)) {
            return res.status(404).json({ success: false, message: "Database file not found." });
        }
        // Force WAL flush so backup captures all latest live transactions
        try {
            db.pragma("wal_checkpoint(TRUNCATE)");
        } catch (e) {
            console.warn("WAL checkpoint warning:", e.message);
        }
        const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
        res.download(DB_PATH, `eesa_backup_${timestamp}.db`);
    } catch (error) {
        console.error("Database backup download error:", error.message);
        res.status(500).json({ success: false, message: "Failed to download database backup." });
    }
});

// Export to Excel (Per event or all)
app.get("/api/admin/export-registrations", requireAdmin, (req, res) => {
    try {
        const eventId = req.query.eventId ? parseInt(req.query.eventId, 10) : null;

        let query = `
            SELECT
                r.id,
                e.title AS event_title,
                r.name,
                r.email,
                r.college_id,
                r.department,
                r.academic_year,
                r.mobile,
                r.payment_status,
                r.registration_id,
                r.qr_number,
                r.payu_txnid,
                r.payu_mihpayid,
                r.razorpay_order_id,
                r.razorpay_payment_id,
                r.utr_number,
                r.payment_vpa,
                r.payment_bank,
                r.payment_amount,
                r.payment_method,
                r.checked_in,
                r.checked_in_at,
                r.paid_at,
                r.created_at
            FROM registrations r
            LEFT JOIN events e ON e.id = r.event_id
        `;
        const params = [];

        if (eventId) {
            query += " WHERE r.event_id = ?";
            params.push(eventId);
        }

        query += " ORDER BY r.id DESC";

        const rows = db.prepare(query).all(...params);

        const exportData = rows.map((r, index) => ({
            "Sr No": index + 1,
            "Event": r.event_title || "General Event",
            "Full Name": r.name,
            "Email Address": r.email || "N/A",
            "College ID": r.college_id,
            "Department": r.department,
            "Academic Year": r.academic_year,
            "Mobile Number": r.mobile,
            "Payment Status": r.payment_status.toUpperCase(),
            "Registration ID": r.registration_id || "N/A",
            "QR Number": r.qr_number || "N/A",
            "Payment ID (PayU)": r.payu_mihpayid || r.razorpay_payment_id || "N/A",
            "Transaction ID": r.payu_txnid || r.razorpay_order_id || "N/A",
            "Bank UTR / RRN / Trans No": r.utr_number || "N/A",
            "Amount (INR)": r.payment_amount ? (r.payment_amount / 100).toFixed(2) : "0.00",
            "Payment Mode": r.payment_method || "N/A",
            "UPI VPA / Bank": r.payment_vpa || r.payment_bank || "N/A",
            "Gate Checked In": r.checked_in === 1 ? "YES" : "NO",
            "Checked In Time": r.checked_in_at || "Not Arrived",
            "Payment Time": r.paid_at || "N/A",
            "Registered At": r.created_at
        }));

        const worksheet = XLSX.utils.json_to_sheet(exportData);
        const workbook = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(workbook, worksheet, "Registrations");

        const buffer = XLSX.write(workbook, { type: "buffer", bookType: "xlsx" });

        const filename = eventId
            ? `EESA_Event_${eventId}_Registrations.xlsx`
            : "EESA_All_Events_Registrations.xlsx";

        res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
        res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
        res.send(buffer);

    } catch (error) {
        console.error("Export error:", error.message);
        res.status(500).json({ success: false, message: "Unable to generate Excel file." });
    }
});

// ========================================
// PAYMENTS & TRANSACTION LEDGER ENDPOINTS
// ========================================

// Get payments ledger with summary and event-wise breakdown
app.get("/api/admin/payments", requireAdmin, (req, res) => {
    try {
        const search = String(req.query.search || "").trim().slice(0, 100);
        const eventId = req.query.eventId ? parseInt(req.query.eventId, 10) : null;
        const status = req.query.status ? String(req.query.status).trim().toLowerCase() : "all";

        let whereClauses = [];
        let params = [];

        if (eventId) {
            whereClauses.push("r.event_id = ?");
            params.push(eventId);
        }

        if (status && status !== "all") {
            whereClauses.push("r.payment_status = ?");
            params.push(status);
        }

        if (search) {
            whereClauses.push(`(
                r.name LIKE ?
                OR COALESCE(r.email, '') LIKE ?
                OR r.college_id LIKE ?
                OR r.mobile LIKE ?
                OR COALESCE(r.payu_mihpayid, '') LIKE ?
                OR COALESCE(r.payu_txnid, '') LIKE ?
                OR COALESCE(r.razorpay_payment_id, '') LIKE ?
                OR COALESCE(r.razorpay_order_id, '') LIKE ?
                OR COALESCE(r.utr_number, '') LIKE ?
                OR COALESCE(r.payment_vpa, '') LIKE ?
                OR COALESCE(r.registration_id, '') LIKE ?
            )`);
            const s = `%${search}%`;
            params.push(s, s, s, s, s, s, s, s, s, s, s);
        }

        const whereSql = whereClauses.length ? `WHERE ${whereClauses.join(" AND ")}` : "";

        const query = `
            SELECT
                r.id,
                r.event_id,
                e.title AS event_title,
                e.fee_paise,
                r.registration_id,
                r.name,
                r.email,
                r.college_id,
                r.department,
                r.academic_year,
                r.mobile,
                r.payu_txnid,
                r.payu_mihpayid,
                r.razorpay_order_id,
                r.razorpay_payment_id,
                r.utr_number,
                r.payment_vpa,
                r.payment_bank,
                r.payment_amount,
                r.payment_currency,
                r.payment_method,
                r.payment_status,
                r.paid_at,
                r.created_at
            FROM registrations r
            LEFT JOIN events e ON e.id = r.event_id
            ${whereSql}
            ORDER BY r.id DESC
            LIMIT 1000
        `;

        const payments = db.prepare(query).all(...params);

        // Filtered summary stats
        let summaryQuery = `
            SELECT
                COUNT(*) AS totalCount,
                COALESCE(SUM(CASE WHEN payment_status = 'paid' THEN 1 ELSE 0 END), 0) AS paidCount,
                COALESCE(SUM(CASE WHEN payment_status = 'pending' THEN 1 ELSE 0 END), 0) AS pendingCount,
                COALESCE(SUM(CASE WHEN payment_status = 'paid' THEN payment_amount ELSE 0 END), 0) AS totalRevenuePaise
            FROM registrations r
        `;
        if (eventId) {
            summaryQuery += ` WHERE r.event_id = ${eventId}`;
        }
        const summary = db.prepare(summaryQuery).get();

        // Event-wise breakdown across all events
        const eventBreakdown = db.prepare(`
            SELECT
                e.id AS event_id,
                e.title AS event_title,
                ROUND(e.fee_paise / 100.0, 2) AS fee_rupees,
                COUNT(r.id) AS total_orders,
                COALESCE(SUM(CASE WHEN r.payment_status = 'paid' THEN 1 ELSE 0 END), 0) AS paid_count,
                ROUND(COALESCE(SUM(CASE WHEN r.payment_status = 'paid' THEN r.payment_amount ELSE 0 END), 0) / 100.0, 2) AS revenue_rupees
            FROM events e
            LEFT JOIN registrations r ON r.event_id = e.id
            GROUP BY e.id
            ORDER BY e.id ASC
        `).all();

        res.json({
            success: true,
            summary: {
                totalCount: summary.totalCount,
                paidCount: summary.paidCount,
                pendingCount: summary.pendingCount,
                totalRevenueRupees: (summary.totalRevenuePaise / 100.0).toFixed(2)
            },
            eventBreakdown,
            payments
        });
    } catch (error) {
        console.error("Payments ledger error:", error.message);
        res.status(500).json({ success: false, message: "Unable to load payments ledger." });
    }
});

// Export payments ledger to Excel (with all payment/order/UTR identifiers)
app.get("/api/admin/export-payments", requireAdmin, (req, res) => {
    try {
        const eventId = req.query.eventId ? parseInt(req.query.eventId, 10) : null;
        const status = req.query.status ? String(req.query.status).trim().toLowerCase() : "all";

        let whereClauses = [];
        let params = [];

        if (eventId) {
            whereClauses.push("r.event_id = ?");
            params.push(eventId);
        }

        if (status && status !== "all") {
            whereClauses.push("r.payment_status = ?");
            params.push(status);
        }

        const whereSql = whereClauses.length ? `WHERE ${whereClauses.join(" AND ")}` : "";

        const query = `
            SELECT
                r.id,
                e.title AS event_title,
                r.name,
                r.email,
                r.college_id,
                r.department,
                r.academic_year,
                r.mobile,
                r.payment_status,
                r.payment_amount,
                r.payment_currency,
                r.payment_method,
                r.payu_txnid,
                r.payu_mihpayid,
                r.razorpay_payment_id,
                r.razorpay_order_id,
                r.utr_number,
                r.payment_vpa,
                r.payment_bank,
                r.registration_id,
                r.paid_at,
                r.created_at
            FROM registrations r
            LEFT JOIN events e ON e.id = r.event_id
            ${whereSql}
            ORDER BY r.id DESC
        `;

        const rows = db.prepare(query).all(...params);

        const exportData = rows.map((r, index) => ({
            "Sr No": index + 1,
            "Event Title": r.event_title || "General Event",
            "Student Name": r.name,
            "Email Address": r.email || "N/A",
            "College ID": r.college_id,
            "Mobile Number": r.mobile,
            "Department": r.department,
            "Academic Year": r.academic_year,
            "Amount (INR)": r.payment_amount ? (r.payment_amount / 100).toFixed(2) : "0.00",
            "Payment Status": (r.payment_status || "PENDING").toUpperCase(),
            "Payment ID (PayU)": r.payu_mihpayid || r.razorpay_payment_id || "N/A",
            "Transaction ID": r.payu_txnid || r.razorpay_order_id || "N/A",
            "Bank UTR / RRN / Trans No": r.utr_number || "N/A",
            "Payment Mode": (r.payment_method || "N/A").toUpperCase(),
            "UPI VPA": r.payment_vpa || "N/A",
            "Bank / Wallet": r.payment_bank || "N/A",
            "Pass Registration ID": r.registration_id || "N/A",
            "Payment Timestamp": r.paid_at || "N/A",
            "Order Created At": r.created_at
        }));

        const worksheet = XLSX.utils.json_to_sheet(exportData);
        const workbook = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(workbook, worksheet, "Payment Ledger");

        const buffer = XLSX.write(workbook, { type: "buffer", bookType: "xlsx" });

        const filename = eventId
            ? `EESA_Event_${eventId}_Payment_Ledger.xlsx`
            : "EESA_All_Events_Payment_Ledger.xlsx";

        res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
        res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
        res.send(buffer);

    } catch (error) {
        console.error("Export payments error:", error.message);
        res.status(500).json({ success: false, message: "Unable to export payments." });
    }
});

// ========================================
// STUDENT REGISTRATION & PAYMENT FLOW
// ========================================

// STEP 1: Register student for a specific event
app.post("/api/create-order", createOrderLimiter, async (req, res) => {
    try {
        const {
            eventId,
            name,
            email,
            collegeId,
            department,
            year,
            mobile
        } = req.body || {};

        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

        if (
            !eventId ||
            !name?.trim() ||
            !email?.trim() ||
            !emailRegex.test(email.trim()) ||
            !collegeId?.trim() ||
            !department?.trim() ||
            !year?.trim() ||
            !/^[0-9]{10}$/.test(mobile || "")
        ) {
            return res.status(400).json({
                error: "Please select an event and fill all details including a valid email address and 10-digit mobile number."
            });
        }

        if (
            name.trim().length > 100 ||
            email.trim().length > 120 ||
            collegeId.trim().length > 50 ||
            department.trim().length > 100 ||
            year.trim().length > 20
        ) {
            return res.status(400).json({
                error: "Input text exceeds maximum permitted character length."
            });
        }

        const targetEvent = db.prepare("SELECT * FROM events WHERE id = ?").get(parseInt(eventId, 10));
        if (!targetEvent) {
            return res.status(404).json({ error: "Selected event does not exist." });
        }

        if (targetEvent.status !== "active") {
            return res.status(400).json({
                error: `Registrations are currently ${targetEvent.status.toUpperCase()} for this event.`
            });
        }

        const normalizedCollegeId = normalizeCollegeId(collegeId);

        // Check event eligibility if restricted
        if (targetEvent.restrict_eligibility === 1) {
            const isEligible = db.prepare(`
                SELECT college_id
                FROM event_eligible_students
                WHERE event_id = ? AND college_id = ?
            `).get(targetEvent.id, normalizedCollegeId);

            if (!isEligible) {
                return res.status(403).json({
                    error: `Your College ID (${normalizedCollegeId}) is not on the approved eligible list for "${targetEvent.title}". Please contact EESA committee coordinators.`
                });
            }
        }

        // Check existing registration for this specific event
        const existingRegistration = db.prepare(`
            SELECT id, payment_status, payu_txnid
            FROM registrations
            WHERE event_id = ? AND college_id = ?
        `).get(targetEvent.id, normalizedCollegeId);

        if (existingRegistration && existingRegistration.payment_status === "paid") {
            return res.status(409).json({
                error: `You are already registered and confirmed for "${targetEvent.title}". Use 'Find My Pass' to download your QR ticket.`
            });
        }

        const feeAmount = targetEvent.fee_paise;

        // FREE EVENT HANDLING (If fee is ₹0)
        if (feeAmount === 0) {
            const registrationId = "EESA-" + crypto.randomUUID().slice(0, 8).toUpperCase();
            const qrNumber = "QR-" + crypto.randomUUID().toUpperCase();
            const qrToken = crypto.randomBytes(32).toString("hex");

            const qrData = JSON.stringify({
                eventId: targetEvent.id,
                registrationId,
                qrNumber,
                token: qrToken
            });
            const qrImage = await generatePassQRCode(qrData);

            const cleanEmail = email.trim().toLowerCase();

            if (existingRegistration) {
                db.prepare(`
                    UPDATE registrations
                    SET name = ?,
                        email = ?,
                        department = ?,
                        academic_year = ?,
                        mobile = ?,
                        registration_id = ?,
                        qr_number = ?,
                        qr_token = ?,
                        payment_status = 'paid',
                        payment_amount = 0,
                        paid_at = CURRENT_TIMESTAMP
                    WHERE id = ?
                `).run(
                    name.trim(),
                    cleanEmail,
                    department.trim(),
                    year.trim(),
                    mobile.trim(),
                    registrationId,
                    qrNumber,
                    qrToken,
                    existingRegistration.id
                );
            } else {
                db.prepare(`
                    INSERT INTO registrations (
                        event_id, name, email, college_id, department, academic_year, mobile,
                        registration_id, qr_number, qr_token, payment_amount,
                        payment_currency, payment_method, payment_status, paid_at
                    )
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'INR', 'free', 'paid', CURRENT_TIMESTAMP)
                `).run(
                    targetEvent.id, name.trim(), cleanEmail, normalizedCollegeId, department.trim(),
                    year.trim(), mobile.trim(), registrationId, qrNumber, qrToken
                );
            }

            return res.json({
                freeEvent: true,
                success: true,
                registrationId,
                qrNumber,
                qrImage,
                eventTitle: targetEvent.title,
                name: name.trim(),
                email: cleanEmail,
                collegeId: normalizedCollegeId,
                department: department.trim(),
                academicYear: year.trim(),
                message: "Registration confirmed! Your free entry pass is ready."
            });
        }

        // PAID EVENT (PayU Hosted / Bolt Order Creation)
        const rupeeAmount = (feeAmount / 100).toFixed(2);
        const { key, salt, actionUrl, env } = resolvePayUCredentials();

        if (!key || !salt) {
            return res.status(503).json({
                error: "PayU credentials are not configured in .env."
            });
        }

        // Generate unique PayU transaction ID
        const txnid = "EESA_" + Date.now() + "_" + crypto.randomBytes(3).toString("hex").toUpperCase();

        const host = req.get("host") || "localhost";
        const isLocal = host.includes("localhost") || host.includes("127.0.0.1");
        const protocol = isLocal ? (req.headers["x-forwarded-proto"] || req.protocol || "http") : "https";
        const baseUrl = process.env.BASE_URL
            ? process.env.BASE_URL.replace(/\/+$/, "")
            : `${protocol}://${host}`;
        const surl = `${baseUrl}/api/payu/callback`;
        const furl = `${baseUrl}/api/payu/callback`;

        const udf1 = normalizedCollegeId;
        const udf2 = department.trim();
        const udf3 = year.trim();
        const udf4 = String(targetEvent.id);
        const udf5 = "";
        const studentEmail = email.trim().toLowerCase();

        const { hash } = generatePayURequestHash({
            key,
            txnid,
            amount: rupeeAmount,
            productinfo: targetEvent.title,
            firstname: name.trim(),
            email: studentEmail,
            udf1,
            udf2,
            udf3,
            udf4,
            udf5,
            salt
        });

        const payuCreds = resolvePayUCredentials();

        if (existingRegistration && existingRegistration.payment_status === "pending") {
            db.prepare(`
                UPDATE registrations
                SET name = ?,
                    email = ?,
                    department = ?,
                    academic_year = ?,
                    mobile = ?,
                    payu_txnid = ?,
                    payment_amount = ?,
                    payment_currency = 'INR',
                    created_at = CURRENT_TIMESTAMP
                WHERE id = ?
            `).run(
                name.trim(), studentEmail, department.trim(), year.trim(), mobile.trim(),
                txnid, feeAmount, existingRegistration.id
            );

            return res.json({
                gateway: "payu",
                key,
                txnid,
                orderId: txnid,
                amount: rupeeAmount,
                currency: "INR",
                productinfo: targetEvent.title,
                firstname: name.trim(),
                email: studentEmail,
                phone: mobile.trim(),
                udf1,
                udf2,
                udf3,
                udf4,
                udf5,
                surl,
                furl,
                hash,
                actionUrl,
                boltScriptUrl: payuCreds.boltScriptUrl,
                env,
                eventTitle: targetEvent.title,
                registrationRecord: existingRegistration.id
            });
        }

        const insertResult = db.prepare(`
            INSERT INTO registrations (
                event_id, name, email, college_id, department, academic_year,
                mobile, payu_txnid, payment_amount, payment_currency, payment_status
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'INR', 'pending')
        `).run(
            targetEvent.id, name.trim(), studentEmail, normalizedCollegeId, department.trim(),
            year.trim(), mobile.trim(), txnid, feeAmount
        );

        res.json({
            gateway: "payu",
            key,
            txnid,
            orderId: txnid,
            amount: rupeeAmount,
            currency: "INR",
            productinfo: targetEvent.title,
            firstname: name.trim(),
            email: studentEmail,
            phone: mobile.trim(),
            udf1,
            udf2,
            udf3,
            udf4,
            udf5,
            surl,
            furl,
            hash,
            actionUrl,
            boltScriptUrl: payuCreds.boltScriptUrl,
            env,
            eventTitle: targetEvent.title,
            registrationRecord: insertResult.lastInsertRowid
        });

    } catch (error) {
        console.error("Create order error:", error.message);
        if (error.message && error.message.includes("UNIQUE constraint failed")) {
            return res.status(409).json({
                error: "A registration record already exists for this Student ID in this event. Use 'Find My Pass'."
            });
        }
        res.status(500).json({ error: "Unable to process registration: " + error.message });
    }
});

// STEP 2: Verify payment and generate QR pass
app.post("/api/verify-payment", async (req, res) => {
    try {
        // ========================================
        // 1. PAYU PAYMENT VERIFICATION
        // ========================================
        if (req.body.txnid || req.body.mihpayid || req.body.txnStatus) {
            const payload = req.body || {};
            const { salt } = resolvePayUCredentials(payload.key);
            const verification = verifyPayUResponseHash(payload, salt);

            if (!verification.isValid) {
                return res.status(400).json({
                    success: false,
                    message: "PayU security hash verification failed. Tampered or unauthenticated transaction rejected."
                });
            }

            const status = (payload.status || payload.txnStatus || "").toLowerCase();
            if (status !== "success" && status !== "successful") {
                return res.status(400).json({
                    success: false,
                    message: `Payment status is '${status}'. Registration pass cannot be generated.`
                });
            }

            const registration = db.prepare(`
                SELECT r.*, e.title AS event_title, e.fee_paise
                FROM registrations r
                LEFT JOIN events e ON e.id = r.event_id
                WHERE r.payu_txnid = ?
            `).get(payload.txnid);

            if (!registration) {
                return res.status(404).json({ success: false, message: "Registration record for this transaction was not found." });
            }

            // Amount tampering defense: ensure paid amount matches fee
            if (registration.payment_amount > 0) {
                const expectedAmount = (registration.payment_amount / 100).toFixed(2);
                const receivedAmount = parseFloat(payload.amount || "0").toFixed(2);
                if (expectedAmount !== receivedAmount) {
                    return res.status(400).json({
                        success: false,
                        message: `Payment amount mismatch: Expected ₹${expectedAmount}, received ₹${receivedAmount}. Transaction flagged.`
                    });
                }
            }

            // Replay defense: verify mihpayid was not used already
            if (payload.mihpayid) {
                const duplicatePayment = db.prepare(`
                    SELECT id, registration_id
                    FROM registrations
                    WHERE payu_mihpayid = ? AND id != ?
                `).get(payload.mihpayid, registration.id);

                if (duplicatePayment) {
                    return res.status(400).json({
                        success: false,
                        message: `Duplicate payment claim rejected: PayU reference ${payload.mihpayid} was already credited to pass ${duplicatePayment.registration_id}.`
                    });
                }
            }

            // If already confirmed:
            if (registration.payment_status === "paid") {
                const qrData = JSON.stringify({
                    eventId: registration.event_id,
                    registrationId: registration.registration_id,
                    qrNumber: registration.qr_number,
                    token: registration.qr_token
                });

                return res.json({
                    success: true,
                    registrationId: registration.registration_id,
                    qrNumber: registration.qr_number,
                    eventTitle: registration.event_title,
                    name: registration.name,
                    email: registration.email,
                    collegeId: registration.college_id,
                    department: registration.department,
                    academicYear: registration.academic_year,
                    qrImage: await generatePassQRCode(qrData),
                    message: "Payment already verified and pass is ready."
                });
            }

            // Generate registration IDs & QR Code
            const registrationId = "EESA-" + crypto.randomUUID().slice(0, 8).toUpperCase();
            const qrNumber = "QR-" + crypto.randomUUID().toUpperCase();
            const qrToken = crypto.randomBytes(32).toString("hex");

            const qrData = JSON.stringify({
                eventId: registration.event_id,
                registrationId,
                qrNumber,
                token: qrToken
            });
            const qrImage = await generatePassQRCode(qrData);

            const utrNumber = payload.bank_ref_num || payload.bankcode || "N/A";
            const paymentVpa = payload.field9 || payload.bankcode || "";
            const paymentBank = payload.mode || "PayU";

            const updateResult = db.prepare(`
                UPDATE registrations
                SET registration_id = ?,
                    qr_number = ?,
                    qr_token = ?,
                    payu_txnid = ?,
                    payu_mihpayid = ?,
                    payment_status = 'paid',
                    payment_method = ?,
                    utr_number = ?,
                    payment_vpa = ?,
                    payment_bank = ?,
                    paid_at = CURRENT_TIMESTAMP
                WHERE id = ? AND payment_status != 'paid'
            `).run(
                registrationId,
                qrNumber,
                qrToken,
                payload.txnid,
                payload.mihpayid || "N/A",
                paymentBank,
                utrNumber,
                paymentVpa,
                paymentBank,
                registration.id
            );

            // Concurrency race condition defense: Another worker (e.g. SURL redirect/callback) committed first
            if (updateResult.changes === 0) {
                const fresh = db.prepare(`
                    SELECT r.*, e.title AS event_title
                    FROM registrations r
                    LEFT JOIN events e ON e.id = r.event_id
                    WHERE r.id = ?
                `).get(registration.id);

                if (fresh && fresh.payment_status === "paid") {
                    const freshQrData = JSON.stringify({
                        eventId: fresh.event_id,
                        registrationId: fresh.registration_id,
                        qrNumber: fresh.qr_number,
                        token: fresh.qr_token
                    });

                    return res.json({
                        success: true,
                        registrationId: fresh.registration_id,
                        qrNumber: fresh.qr_number,
                        qrImage: await generatePassQRCode(freshQrData),
                        eventTitle: fresh.event_title || registration.event_title,
                        name: fresh.name,
                        email: fresh.email,
                        collegeId: fresh.college_id,
                        department: fresh.department,
                        academicYear: fresh.academic_year,
                        message: `Payment confirmed for "${fresh.event_title || registration.event_title}"! Entry pass is generated.`
                    });
                }
            }

            return res.json({
                success: true,
                registrationId,
                qrNumber,
                qrImage,
                eventTitle: registration.event_title,
                name: registration.name,
                email: registration.email,
                collegeId: registration.college_id,
                department: registration.department,
                academicYear: registration.academic_year,
                message: `Payment confirmed for "${registration.event_title}"! Entry pass is generated.`
            });
        }

        return res.status(400).json({
            success: false,
            message: "Missing PayU payment response parameters. Please complete checkout through PayU."
        });

    } catch (error) {
        console.error("Verify payment error:", error.message);
        res.status(500).json({ success: false, message: "Verification failed: " + error.message });
    }
});
// ========================================
// FIND / RETRIEVE EXISTING PASSES
// ========================================

app.post("/api/find-pass", findPassLimiter, async (req, res) => {
    try {
        const { collegeId, mobile, eventId } = req.body || {};

        if (!collegeId?.trim() || !mobile?.trim()) {
            return res.status(400).json({
                success: false,
                message: "Please enter both College ID and Mobile Number."
            });
        }

        const normalizedCollegeId = normalizeCollegeId(collegeId);
        const cleanMobile = mobile.trim();

        let query = `
            SELECT r.*, e.title AS event_title, e.date AS event_date, e.venue AS event_venue
            FROM registrations r
            LEFT JOIN events e ON e.id = r.event_id
            WHERE r.college_id = ?
              AND r.mobile = ?
              AND r.payment_status = 'paid'
        `;
        const params = [normalizedCollegeId, cleanMobile];

        if (eventId) {
            query += " AND r.event_id = ?";
            params.push(parseInt(eventId, 10));
        }

        query += " ORDER BY r.id DESC";

        const passes = db.prepare(query).all(...params);

        if (!passes.length) {
            return res.status(404).json({
                success: false,
                message: "No confirmed event passes found matching this College ID and Mobile Number."
            });
        }

        // Attach QR data URL to each pass
        const enrichedPasses = await Promise.all(passes.map(async (p) => {
            const qrData = JSON.stringify({
                eventId: p.event_id,
                registrationId: p.registration_id,
                qrNumber: p.qr_number,
                token: p.qr_token
            });
            return {
                name: p.name,
                email: p.email,
                collegeId: p.college_id,
                department: p.department,
                academicYear: p.academic_year,
                registrationId: p.registration_id,
                qrNumber: p.qr_number,
                eventTitle: p.event_title,
                eventDate: p.event_date,
                eventVenue: p.event_venue,
                paidAt: p.paid_at,
                checkedIn: p.checked_in === 1,
                checkedInAt: p.checked_in_at,
                qrImage: await generatePassQRCode(qrData)
            };
        }));

        res.json({
            success: true,
            totalPasses: enrichedPasses.length,
            passes: enrichedPasses
        });

    } catch (error) {
        console.error("Find pass error:", error.message);
        res.status(500).json({ success: false, message: "Error retrieving passes: " + error.message });
    }
});

// ========================================
// PAYU INDIA PAYMENT GATEWAY (TEST & DEMO SUITE)
// ========================================

const PAYU_TEST_URL = "https://test.payu.in/_payment";
const PAYU_PROD_URL = "https://secure.payu.in/_payment";

// Helper to determine key & salt
function resolvePayUCredentials(customKey, customSalt) {
    const key = (customKey || process.env.PAYU_MERCHANT_KEY || "").trim();
    const salt = (customSalt || process.env.PAYU_MERCHANT_SALT || "").trim();
    const env = (process.env.PAYU_ENV || "prod").toLowerCase().trim();
    const isLive = env === "prod" || env === "production" || env === "live";
    const actionUrl = isLive ? PAYU_PROD_URL : PAYU_TEST_URL;
    const boltScriptUrl = isLive
        ? "https://jssdk.payu.in/bolt/bolt.min.js" 
        : "https://jssdk-uat.payu.in/bolt/bolt.min.js";
    return { key, salt, env: isLive ? "prod" : "test", isLive, actionUrl, boltScriptUrl };
}

// SHA-512 Request Hash calculation
// Formula: sha512(key|txnid|amount|productinfo|firstname|email|udf1|udf2|udf3|udf4|udf5||||||salt)
function generatePayURequestHash({ key, txnid, amount, productinfo, firstname, email, udf1 = "", udf2 = "", udf3 = "", udf4 = "", udf5 = "", salt }) {
    const hashString = `${key}|${txnid}|${amount}|${productinfo}|${firstname}|${email}|${udf1}|${udf2}|${udf3}|${udf4}|${udf5}||||||${salt}`;
    const hash = crypto.createHash("sha512").update(hashString).digest("hex").toLowerCase();
    return { hash, hashString };
}

// SHA-512 Response Hash verification
// Formula: sha512(salt|status||||||udf5|udf4|udf3|udf2|udf1|email|firstname|productinfo|amount|txnid|key)
// Or with additionalCharges: sha512(additionalCharges|salt|status||||||udf5|udf4|udf3|udf2|udf1|email|firstname|productinfo|amount|txnid|key)
function verifyPayUResponseHash(params, salt) {
    const {
        key = "",
        txnid = "",
        amount = "",
        productinfo = "",
        firstname = "",
        email = "",
        status = "",
        udf1 = "",
        udf2 = "",
        udf3 = "",
        udf4 = "",
        udf5 = "",
        additionalCharges = "",
        hash = ""
    } = params;

    let reverseString;
    if (additionalCharges) {
        reverseString = `${additionalCharges}|${salt}|${status}||||||${udf5}|${udf4}|${udf3}|${udf2}|${udf1}|${email}|${firstname}|${productinfo}|${amount}|${txnid}|${key}`;
    } else {
        reverseString = `${salt}|${status}||||||${udf5}|${udf4}|${udf3}|${udf2}|${udf1}|${email}|${firstname}|${productinfo}|${amount}|${txnid}|${key}`;
    }

    const calculatedHash = crypto.createHash("sha512").update(reverseString).digest("hex").toLowerCase();
    const receivedHash = (hash || "").toLowerCase();
    const isValid = calculatedHash.length > 0 && calculatedHash === receivedHash;

    return {
        isValid,
        calculatedHash,
        receivedHash,
        reverseString
    };
}

// Config endpoint: Returns current PayU configuration state
app.get("/api/payu/config", (req, res) => {
    const creds = resolvePayUCredentials();
    res.json({
        configured: !!creds.key && !!creds.salt,
        env: creds.env,
        isLive: creds.isLive,
        key: creds.key || "",
        hasSalt: !!creds.salt,
        actionUrl: creds.actionUrl,
        boltScriptUrl: creds.boltScriptUrl
    });
});
// Endpoint: HTTP POST/GET Callback handler for PayU Hosted Checkout (surl & furl)
app.all(["/api/payu/callback", "/api/payu/success", "/api/payu/failure"], async (req, res) => {
    try {
        if (req.method === "GET" && (!req.query || Object.keys(req.query).length === 0)) {
            return res.redirect("/#passes");
        }

        res.removeHeader("X-Frame-Options");

        const payload = req.method === "POST" ? (req.body || {}) : (req.query || {});
        const { salt } = resolvePayUCredentials(payload.key);
        const verification = verifyPayUResponseHash(payload, salt);

        const status = (payload.status || "").toLowerCase();
        const isSuccess = verification.isValid && status === "success";

        let qrImage = "";
        let registrationId = "";
        let qrNumber = "";
        let matchedStudentName = payload.firstname || "Student";
        let matchedEventTitle = payload.productinfo || "EESA Event";

        let existing = null;
        if (payload.txnid) {
            existing = db.prepare(`
                SELECT r.*, e.title AS event_title
                FROM registrations r
                LEFT JOIN events e ON e.id = r.event_id
                WHERE r.payu_txnid = ?
            `).get(payload.txnid);
        }

        if (isSuccess && existing) {
            matchedStudentName = existing.name;
            matchedEventTitle = existing.event_title || payload.productinfo;

            if (existing.payment_status === "paid") {
                registrationId = existing.registration_id;
                qrNumber = existing.qr_number;
                const qrData = JSON.stringify({
                    eventId: existing.event_id,
                    registrationId: existing.registration_id,
                    qrNumber: existing.qr_number,
                    token: existing.qr_token
                });
                qrImage = await QRCode.toDataURL(qrData);
            } else {
                // Verify amount
                if (existing.payment_amount > 0) {
                    const expectedAmount = (existing.payment_amount / 100).toFixed(2);
                    const receivedAmount = parseFloat(payload.amount || "0").toFixed(2);
                    if (expectedAmount !== receivedAmount) {
                        return res.status(400).send("Payment amount mismatch detected. Transaction flagged.");
                    }
                }

                registrationId = "EESA-" + crypto.randomUUID().slice(0, 8).toUpperCase();
                qrNumber = "QR-" + crypto.randomUUID().toUpperCase();
                const qrToken = crypto.randomBytes(32).toString("hex");

                const qrData = JSON.stringify({
                    eventId: existing.event_id,
                    registrationId,
                    qrNumber,
                    token: qrToken
                });
                qrImage = await QRCode.toDataURL(qrData);

                const updateRes = db.prepare(`
                    UPDATE registrations
                    SET registration_id = ?,
                        qr_number = ?,
                        qr_token = ?,
                        payu_txnid = ?,
                        payu_mihpayid = ?,
                        payment_status = 'paid',
                        payment_method = ?,
                        utr_number = ?,
                        payment_vpa = ?,
                        payment_bank = ?,
                        paid_at = CURRENT_TIMESTAMP
                    WHERE id = ? AND payment_status != 'paid'
                `).run(
                    registrationId,
                    qrNumber,
                    qrToken,
                    payload.txnid,
                    payload.mihpayid || "N/A",
                    payload.mode || "PayU",
                    payload.bank_ref_num || "N/A",
                    payload.field9 || payload.bankcode || "",
                    payload.mode || "PayU",
                    existing.id
                );

                if (updateRes.changes === 0) {
                    // Concurrent handler (verify-payment) committed right beforehand
                    const fresh = db.prepare("SELECT * FROM registrations WHERE id = ?").get(existing.id);
                    if (fresh && fresh.payment_status === "paid") {
                        registrationId = fresh.registration_id;
                        qrNumber = fresh.qr_number;
                        const freshQrData = JSON.stringify({
                            eventId: fresh.event_id,
                            registrationId: fresh.registration_id,
                            qrNumber: fresh.qr_number,
                            token: fresh.qr_token
                        });
                        qrImage = await QRCode.toDataURL(freshQrData);
                    }
                }
            }
        } else if (isSuccess) {
            registrationId = "EESA-PAYU-" + crypto.randomUUID().slice(0, 8).toUpperCase();
            qrNumber = "QR-" + (payload.mihpayid || payload.txnid || Date.now());
            const qrToken = crypto.randomBytes(24).toString("hex");

            const qrData = JSON.stringify({
                gateway: "PayU",
                registrationId,
                qrNumber,
                token: qrToken,
                txnid: payload.txnid,
                mihpayid: payload.mihpayid,
                amount: payload.amount
            });
            qrImage = await QRCode.toDataURL(qrData);
        }

        // Return an academic callback receipt page
        const html = `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>PayU Payment Confirmation • EESA JSPM</title>
    <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600;700&family=Playfair+Display:wght@700&display=swap" rel="stylesheet">
    <style>
        * { box-sizing: border-box; margin: 0; padding: 0; }
        body { font-family: 'Inter', sans-serif; background: #0F172A; color: #E2E8F0; padding: 20px; display: flex; justify-content: center; align-items: center; min-height: 100vh; }
        .receipt-card { background: #1E293B; border: 1px solid #334155; border-radius: 16px; max-width: 620px; width: 100%; box-shadow: 0 25px 50px -12px rgba(0,0,0,0.5); overflow: hidden; }
        .receipt-header { padding: 28px 24px; text-align: center; background: ${isSuccess ? 'linear-gradient(135deg, #065F46 0%, #047857 100%)' : 'linear-gradient(135deg, #991B1B 0%, #B91C1C 100%)'}; }
        .receipt-icon { font-size: 52px; margin-bottom: 12px; }
        .receipt-title { font-family: 'Playfair Display', serif; font-size: 24px; font-weight: 700; color: #FFFFFF; }
        .receipt-sub { font-size: 14px; opacity: 0.9; margin-top: 6px; }
        .receipt-body { padding: 28px; }
        .badge { display: inline-block; padding: 4px 12px; border-radius: 9999px; font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.5px; }
        .badge-verified { background: #059669; color: #FFFFFF; }
        .badge-danger { background: #DC2626; color: #FFFFFF; }
        .meta-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; margin: 20px 0; background: #0F172A; padding: 18px; border-radius: 12px; border: 1px solid #334155; }
        .meta-item { display: flex; flex-direction: column; }
        .meta-label { font-size: 11px; text-transform: uppercase; color: #94A3B8; font-weight: 600; letter-spacing: 0.5px; }
        .meta-val { font-size: 14px; color: #F8FAFC; font-weight: 600; margin-top: 3px; word-break: break-all; }
        .qr-section { text-align: center; background: #FFFFFF; color: #0F172A; padding: 20px; border-radius: 12px; margin: 20px 0; border: 2px solid #F5B700; }
        .qr-img { width: 180px; height: 180px; margin: 10px auto; display: block; border-radius: 8px; }
        .qr-pass-title { font-weight: 700; font-size: 16px; color: #1F3B8C; }
        .btn-group { display: flex; gap: 12px; margin-top: 24px; }
        .btn { flex: 1; padding: 12px 18px; border-radius: 10px; font-weight: 600; text-align: center; text-decoration: none; font-size: 14px; cursor: pointer; border: none; transition: all 0.2s; }
        .btn-gold { background: #F5B700; color: #0F172A; }
        .btn-gold:hover { background: #D9A300; }
        .btn-outline { background: transparent; border: 1px solid #475569; color: #E2E8F0; }
        .btn-outline:hover { background: #334155; }
        .hash-box { background: #0B1120; border: 1px solid #1E293B; border-radius: 8px; padding: 12px; font-family: monospace; font-size: 11px; color: #94A3B8; margin-top: 16px; word-break: break-all; }
    </style>
</head>
<body>
    <div class="receipt-card">
        <div class="receipt-header">
            <div class="receipt-icon">${isSuccess ? '✅' : '❌'}</div>
            <h1 class="receipt-title">${isSuccess ? 'Payment Confirmed' : 'Payment Failed / Cancelled'}</h1>
            <p class="receipt-sub">${isSuccess ? 'Official Academic Entry Pass Issued' : 'Transaction Not Completed by Payment Gateway'}</p>
        </div>
        <div class="receipt-body">
            <div style="display:flex; justify-content:space-between; align-items:center;">
                <span class="badge ${verification.isValid ? 'badge-verified' : 'badge-danger'}">
                    ${verification.isValid ? '✓ Official PayU Security Hash Verified' : '✗ Security Signature Mismatch'}
                </span>
                <span style="font-size:12px; color:#94A3B8;">${new Date().toLocaleTimeString()}</span>
            </div>

            <div class="meta-grid">
                <div class="meta-item">
                    <span class="meta-label">Transaction ID</span>
                    <span class="meta-val">${payload.txnid || 'N/A'}</span>
                </div>
                <div class="meta-item">
                    <span class="meta-label">PayU Reference (mihpayid)</span>
                    <span class="meta-val">${payload.mihpayid || 'N/A'}</span>
                </div>
                <div class="meta-item">
                    <span class="meta-label">Amount Paid</span>
                    <span class="meta-val" style="color:#F5B700; font-size:16px;">₹ ${payload.amount || '0.00'}</span>
                </div>
                <div class="meta-item">
                    <span class="meta-label">Payment Mode</span>
                    <span class="meta-val">${payload.mode || 'Online'}</span>
                </div>
                <div class="meta-item">
                    <span class="meta-label">Bank Ref Number</span>
                    <span class="meta-val">${payload.bank_ref_num || 'N/A'}</span>
                </div>
                <div class="meta-item">
                    <span class="meta-label">Product / Event</span>
                    <span class="meta-val">${payload.productinfo || 'N/A'}</span>
                </div>
            </div>

            ${isSuccess && qrImage ? `
            <div class="qr-section">
                <div class="qr-pass-title">🎫 Official Confirmed Digital Entry Pass</div>
                <p style="font-size:12px; color:#64748B;">Student: <strong>${escapeHtml(matchedStudentName)}</strong> • Reg ID: <strong>${registrationId}</strong></p>
                <img src="${qrImage}" alt="QR Entry Pass" class="qr-img">
                <p style="font-size:11px; color:#475569; margin-bottom: 12px;">Present this official QR code at the registration gate scanner.</p>
                <a href="${qrImage}" download="EESA-${registrationId}.png" class="btn btn-gold" style="display:inline-block; max-width:240px; padding:10px 18px; margin:0 auto; font-size:13px; text-decoration:none;">⬇️ Download Pass Image</a>
            </div>
            ` : ''}

            <details class="hash-box" style="cursor:pointer;">
                <summary style="font-weight:600; font-size:12px; color:#cbd5e1;">🔒 Security Signature Details (${verification.isValid ? 'Verified Authentic' : 'Mismatch'})</summary>
                <div style="margin: 8px 0 4px; font-size:11px;">Verification Status: ${verification.isValid ? '<span style="color:#10B981">✓ Verified SHA-512 Signature</span>' : '<span style="color:#EF4444">✗ Signature Mismatch</span>'}</div>
                <div style="font-size:11px; word-break:break-all;">Transaction Ref: ${payload.txnid || 'N/A'} • PayU ID: ${payload.mihpayid || 'N/A'}</div>
            </details>

            <div class="btn-group">
                <a href="/#passes" class="btn btn-gold">View My Passes Desk ➔</a>
                <a href="/" class="btn btn-outline">← Back to EESA Home</a>
            </div>
        </div>
    </div>
</body>
</html>`;

        res.send(html);

    } catch (err) {
        console.error("PayU callback error:", err);
        res.status(500).send("<h3>Error processing PayU callback</h3><p>" + err.message + "</p><a href='/'>Return to EESA Portal</a>");
    }
});

// Global centralized error-handling middleware
app.use((err, req, res, next) => {
    if (err instanceof SyntaxError && err.status === 400 && "body" in err) {
        return res.status(400).json({ success: false, message: "Malformed JSON payload rejected." });
    }
    console.error("Unhandled server exception:", err);
    res.status(500).json({ success: false, message: "Internal server error occurred." });
});

// Start server
app.listen(PORT, () => {
    console.log(`EESA Website running at http://localhost:${PORT}`);
    console.log(`Admin Portal accessible at http://localhost:${PORT}${ADMIN_PATH}`);
});