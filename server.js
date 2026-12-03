// C:\Users\SMC\Documents\GitHub\AWS-Suretalk-2.0-bACKEND\server.js
require('dotenv').config();

// Keepalive agent for AWS SDK and Stripe only.
// AWS NAT gateway silently drops idle TCP connections after ~350 seconds.
// Do NOT set https.globalAgent — it interferes with the Twilio SDK's own HTTP client.
const https = require('https');
const keepAliveAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 60_000,
  freeSocketTimeout: 45_000
});

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const slowDown = require('express-slow-down');
const { createLogger, format, transports } = require('winston');
const AWS = require('aws-sdk');
const WebSocket = require('ws');
const logger = require('./utils/logger');
const { v4: uuidv4 } = require('uuid');
const { normalizeTier } = require('./utils/tierMapping');
const axios = require('axios');
const { authenticate } = require('./middleware/auth');
const { requireAudioSignature, signedEc2RecordingUrl, signedEc2S3Url, TTL: AUDIO_TTL } = require('./utils/audioSigning');
const { archiveDeletedFromPhone } = require('./utils/recordingArchive');
const willRelease = require('./utils/willRelease');
const { findDependentMessages, cancelDependentMessages, recordingKey, rescheduleFromPhone } = require('./utils/scheduledDependencies');
const EC2_STREAM_URL = process.env.EC2_STREAM_URL || 'https://test-api.suretalknow.com';

const settingsRoutes = require('./routes/settings');
const devicesRoutes = require('./routes/devices');
const backupRoutes = require('./routes/backup');



// Initialize AWS SDK
AWS.config.update({
  region: process.env.AWS_REGION || 'eu-central-1',
  accessKeyId: process.env.AWS_ACCESS_KEY_ID,
  secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
  httpOptions: { agent: keepAliveAgent }
});



// Initialize Express
const app = express();

// Security middleware
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      scriptSrc: ["'self'"],
      imgSrc: ["'self'", "data:", "https:"],
      mediaSrc: [
        "'self'",
        "https://test-api.suretalknow.com",
        "https://*.amazonaws.com",
        "blob:"
      ],
      connectSrc: [
        "'self'",
        "https://test-api.suretalknow.com",
        "https://*.amazonaws.com",
        "wss://tbmvpkvtm2.eu-central-1.awsapprunner.com"
      ]
    }
  },
  crossOriginResourcePolicy: { policy: "cross-origin" },
  crossOriginEmbedderPolicy: false
}));

app.set('trust proxy', 1);

// Attach a unique request ID to every request for tracing
app.use((req, res, next) => {
  req.requestId = uuidv4();
  res.setHeader('X-Request-ID', req.requestId);
  next();
});

app.use((req, res, next) => {
  if (req.method === 'OPTIONS') return next();
  next();
});

// CORS configuration
const corsOptions = {
  origin: process.env.NODE_ENV === 'production'
    ? [
        'https://suretalk.com',
        'https://www.suretalk.com',
        'https://test-api.suretalknow.com',
        'https://admin.suretalk.com',
        'https://main.dz6waicb3343e.amplifyapp.com',
        'https://app.suretalknow.com',
        process.env.FRONTEND_URL
      ].filter(Boolean)
    : ['http://localhost:3000', 'http://localhost:3001'],
  credentials: true,
  optionsSuccessStatus: 200,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
  exposedHeaders: ['Content-Length', 'X-Request-Id', 'X-Request-ID']
};

// Handle preflight requests explicitly
app.options('*', cors(corsOptions));
app.use(cors(corsOptions));

// Rate limiting
// General per-IP limit. Kept generous because many real users can share one IP (offices, schools,
// mobile carriers); abuse-prone endpoints get the stricter limits below.
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  // GENERAL_RATE_LIMIT lets a staging copy raise the limit for load tests
  max: Number(process.env.GENERAL_RATE_LIMIT) || (process.env.NODE_ENV === 'development' ? 5000 : 1500),
  message: 'Too many requests from this IP, please try again later.',
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: false
});
app.use('/api/', limiter);

const adminRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  skipSuccessfulRequests: true,
  message: 'Too many login attempts. Please try again later.',
  standardHeaders: true,
  legacyHeaders: false
});

const adminSlowDown = slowDown({
  windowMs: 15 * 60 * 1000,
  delayAfter: 3,
  delayMs: (used, req) => (used - req.slowDown.limit) * 1000,
  maxDelayMs: 10000
});

// Auth route slow-down: 500ms fixed delay after 50 requests per 15 minutes
const authSlowDown = slowDown({
  windowMs: 15 * 60 * 1000,
  delayAfter: 50,
  delayMs: () => 500
});

// Strict per-IP limits on abuse-prone auth endpoints (in addition to the general limiter)
const jsonLimitMessage = (error) => ({ success: false, error });

// Password / 2FA guessing — only failed attempts count
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  message: jsonLimitMessage('Too many login attempts from this network. Please try again in 15 minutes.')
});

// Endpoints that send an email or SMS (costs money, can be used to spam people)
const messageSendLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: jsonLimitMessage('Too many requests from this network. Please try again later.')
});

// Lookups that reveal whether an account exists
const lookupLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: jsonLimitMessage('Too many requests from this network. Please try again later.')
});

app.use(['/api/auth/login', '/api/auth/2fa/verify', '/api/auth/admin-login', '/api/auth/admin/request-status'], loginLimiter);
app.use(['/api/auth/register', '/api/auth/forgot-password', '/api/auth/resend-verification', '/api/auth/send-claim-otp', '/api/auth/admin/request'], messageSendLimiter);
app.use(['/api/auth/check-phone', '/api/auth/claim-account', '/api/auth/reset-password'], lookupLimiter);
// Public "change my phone ID or PIN" page: sending codes costs money, the rest reveals / changes accounts
app.use(['/api/pin-reset/send-code', '/api/pin-reset/send-new-number-code'], messageSendLimiter);
app.use(['/api/pin-reset/lookup', '/api/pin-reset/check-code', '/api/pin-reset/set-pin', '/api/pin-reset/change-number'], lookupLimiter);
// Voice will postpone links from warning texts: guessing PINs/codes, and texting codes
app.use('/api/will-release/link', lookupLimiter);
app.use(/^\/api\/will-release\/link\/[^/]+\/send-code$/, messageSendLimiter);

// IMPORTANT: Custom body parser that excludes webhook routes
app.use((req, res, next) => {
  if (req.originalUrl === '/api/billing/webhook') {
    // Don't parse webhook requests as JSON - Stripe needs raw body
    next();
  } else {
    // Parse all other requests as JSON
    express.json({ limit: '10mb' })(req, res, next);
  }
});

app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Request logging
app.use((req, res, next) => {
  logger.info({
    method: req.method,
    url: req.url,
    ip: req.ip,
    userAgent: req.get('user-agent')
  });
  next();
});

// Health check endpoint
app.get('/health', (req, res) => {
  res.status(200).json({
    status: 'healthy',
    timestamp: new Date().toISOString(),
    service: 'SureTalk API',
    version: '2.0.0'
  });
});

// Maintenance mode (switched on from the admin Settings page)
const { maintenanceGate, maintenanceStatus } = require('./middleware/maintenance');
app.get('/api/status/maintenance', maintenanceStatus);
app.use(maintenanceGate);

// API Routes - IMPORTANT: Webhook route must be defined BEFORE routes that need JSON
// Dedicated Stripe webhook handler — registered before billing router so it takes priority
app.use('/api/billing/webhook', express.raw({ type: 'application/json' }), require('./routes/stripeWebhook'));
app.use('/api/billing', require('./routes/billing'));
// Twilio status webhooks — no auth, Twilio POSTs urlencoded to these
app.use('/api/webhooks/twilio', require('./routes/twilioWebhook'));

// Other API Routes
app.use('/api/admin/login', adminSlowDown, adminRateLimit);
app.use('/api/auth', authSlowDown, require('./routes/auth'));
app.use('/api/users', require('./routes/users'));
app.use('/api/pin-reset', require('./routes/phoneReset'));
app.use('/api/will-release', require('./routes/willRelease'));
app.use('/api/voice-notes', require('./routes/voiceNotes'));
app.use('/api/contacts', require('./routes/contacts'));
app.use('/api/vault', require('./routes/vault'));
app.use('/api/scheduled', require('./routes/scheduled'));
app.use('/api/admin', require('./routes/adminUsers'));
app.use('/api/admin', require('./routes/adminWills'));
app.use('/api/admin', require('./routes/adminScheduled'));
app.use('/api/admin', require('./routes/adminLogs'));
app.use('/api/admin', require('./routes/adminStorage'));
app.use('/api/admin', require('./routes/adminRequests'));
app.use('/api/admin', require('./routes/admin'));
app.use('/api/settings', settingsRoutes);
app.use('/api/devices', devicesRoutes);
app.use('/api/backup', backupRoutes);
app.use('/api/notifications', require('./routes/notifications').router);
app.use('/api/storage', require('./routes/storage'));
app.use('/api/play', require('./routes/play'));
app.use('/api/auth', require('./routes/adminAuth'));
app.use('/api/super-admin', require('./routes/superAdmin'));





// ==================== Sync Routes - Handle incoming payloads from IVR Lambdas ====================

// The same phone number can be stored with or without +1 / formatting; compare digits only.
// '+15551234567' and '5551234567' match each other (US); other numbers must match exactly.
const phoneDigitVariants = (phone) => {
  const d = String(phone || '').replace(/[^0-9]/g, '');
  if (d.length === 10) return [d, `1${d}`];
  if (d.length === 11 && d.startsWith('1')) return [d, d.slice(1)];
  return [d];
};

// The live app account for a phone-line number, however the number was stored
const findUserIdByPhone = async (phone) => {
  if (!phone) return null;
  const exact = await pool.query('SELECT id FROM users WHERE phone = $1 AND deleted_at IS NULL LIMIT 1', [phone]);
  if (exact.rows.length) return exact.rows[0].id;
  const r = await pool.query(
    `SELECT id FROM users WHERE regexp_replace(phone, '[^0-9]', '', 'g') = ANY($1) AND deleted_at IS NULL
     ORDER BY created_at LIMIT 1`,
    [phoneDigitVariants(phone)]
  );
  return r.rows[0]?.id || null;
};

// Auth middleware for sync routes (use shared token, not user auth)
const syncAuth = (req, res, next) => {
  const auth = req.headers.authorization;
  if (!auth || auth !== `Bearer ${process.env.IVR_SYNC_TOKEN}`) {
    return res.status(401).json({ success: false, error: 'Unauthorized' });
  }
  next();
};

// Receive new/updated user from IVR
app.post('/api/sync/user', syncAuth, async (req, res) => {
  const {
    userId,
    subscription_tier,
    status,
    createdAt,
    action,
    stripeCustomerId,
    stripeSubscriptionId,
    subscriptionStatus
  } = req.body;
  const normalizedTier = normalizeTier(subscription_tier);

  try {
    // Audit log — record every incoming sync regardless of outcome
    await pool.query(
      `INSERT INTO sync_received_log (source, event_type, payload)
       VALUES ('ivr', $1, $2)`,
      [action || 'unknown', JSON.stringify(req.body)]
    );

    // PIN or phone-number change made on a call (UpdateuserloginsNew sends no action, just fieldsUpdated)
    if (!action && Array.isArray(req.body.fieldsUpdated)) {
      const { oldUserId } = req.body;
      if (req.body.fieldsUpdated.includes('userId') && oldUserId && oldUserId !== userId) {
        const current = await pool.query(
          `SELECT id FROM users WHERE regexp_replace(phone, '[^0-9]', '', 'g') = ANY($1) AND deleted_at IS NULL`,
          [phoneDigitVariants(oldUserId)]
        );
        const taken = await pool.query(
          `SELECT id FROM users WHERE regexp_replace(phone, '[^0-9]', '', 'g') = ANY($1)`,
          [phoneDigitVariants(userId)]
        );
        if (current.rows.length && taken.rows.length && taken.rows[0].id !== current.rows[0].id) {
          console.warn(`Phone change from IVR skipped: ${userId} already belongs to another app account`);
          return res.status(409).json({ success: false, error: 'New number already used by another account' });
        }
        if (current.rows.length) {
          await pool.query(`UPDATE users SET phone = $1, updated_at = NOW() WHERE id = $2`, [userId, current.rows[0].id]);
        }
      }
      // PIN-only change: the app doesn't store phone PINs, nothing to update
      return res.status(200).json({ success: true });
    }

    if (action === 'unsubscribe') {
      // Unsubscribing on a call = move to the free Lite plan on both sides. The account stays usable
      // (status 'active'), any paid Stripe subscription is cancelled now so the plans can't drift apart.
      const r = await pool.query(
        `SELECT id, stripe_subscription_id FROM users
         WHERE regexp_replace(phone, '[^0-9]', '', 'g') = ANY($1) AND deleted_at IS NULL`,
        [phoneDigitVariants(userId)]
      );
      for (const u of r.rows) {
        if (u.stripe_subscription_id && process.env.STRIPE_SECRET_KEY) {
          try {
            await require('stripe')(process.env.STRIPE_SECRET_KEY).subscriptions.cancel(u.stripe_subscription_id);
          } catch (stripeErr) {
            console.error(`Unsubscribe from IVR: Stripe cancel failed for ${u.id}: ${stripeErr.message}`);
          }
        }
        const lite = require('./utils/planLimits').limitsFor('LITE');
        await pool.query(
          `UPDATE users
           SET subscription_tier = 'LITE', subscription_status = 'active', stripe_subscription_id = NULL,
               storage_limit_gb = $2, contacts_limit = $3, voice_notes_limit = $4, updated_at = NOW()
           WHERE id = $1`,
          [u.id, lite.storageGb, lite.contacts, lite.voiceNotes]
        );
      }
    } else if (action === 'create' || action === 'update') {
      // Check if user already exists and is claimed (has password_hash set)
      const existing = await pool.query(
        `SELECT id, password_hash FROM users WHERE phone = $1`,
        [userId]
      );

      // A plan change by phone also moves the account's limits (otherwise a phone upgrade stays at the old limits)
      const planLim = require('./utils/planLimits').limitsFor(normalizedTier);
      if (existing.rows.length > 0 && existing.rows[0].password_hash) {
        // Claimed account — only update subscription fields, never touch name/email/password
        await pool.query(
          `UPDATE users
           SET subscription_tier          = $1,
               subscription_status        = $2,
               stripe_customer_id         = COALESCE($3, stripe_customer_id),
               stripe_subscription_id     = COALESCE($4, stripe_subscription_id),
               stripe_subscription_status = COALESCE($5, stripe_subscription_status),
               storage_limit_gb = $7, contacts_limit = $8, voice_notes_limit = $9,
               updated_at                 = NOW()
           WHERE phone = $6`,
          [
            normalizedTier,
            status || 'active',
            stripeCustomerId,
            stripeSubscriptionId,
            subscriptionStatus,
            userId,
            planLim.storageGb, planLim.contacts, planLim.voiceNotes
          ]
        );
      } else {
        // New or unclaimed user — full upsert
        await pool.query(
          `INSERT INTO users (
              phone, subscription_tier, status, created_at,
              source, stripe_customer_id, stripe_subscription_id, stripe_subscription_status,
              storage_limit_gb, contacts_limit, voice_notes_limit
           )
           VALUES ($1, $2, $3, $4, 'ivr', $5, $6, $7, $8, $9, $10)
           ON CONFLICT (phone) DO UPDATE SET
             subscription_tier          = EXCLUDED.subscription_tier,
             status                     = EXCLUDED.status,
             stripe_customer_id         = EXCLUDED.stripe_customer_id,
             stripe_subscription_id     = EXCLUDED.stripe_subscription_id,
             stripe_subscription_status = EXCLUDED.stripe_subscription_status,
             storage_limit_gb           = EXCLUDED.storage_limit_gb,
             contacts_limit             = EXCLUDED.contacts_limit,
             voice_notes_limit          = EXCLUDED.voice_notes_limit,
             updated_at                 = NOW()`,
          [
            userId,
            normalizedTier,
            status || 'active',
            createdAt || new Date(),
            stripeCustomerId,
            stripeSubscriptionId,
            subscriptionStatus,
            planLim.storageGb, planLim.contacts, planLim.voiceNotes
          ]
        );
      }
    } else {
      return res.status(400).json({ success: false, error: 'Invalid action' });
    }

    res.status(200).json({ success: true });
  } catch (err) {
    console.error('Sync user error:', err);
    res.status(500).json({ success: false });
  }
});

// Receive new/updated slot from IVR
app.post('/api/sync/slot', syncAuth, async (req, res) => {
  const {
    userId,           // phone number from IVR
    slotNumber,       // we can log it but won't use it for uniqueness
    voiceMessage,     // this is the s3_key or full URL — use as unique identifier
    createdAt,
    action,
    contact,          // contact phone for updateContact action
    source = 'ivr',
    type              // optional: 'will' routes to voice_wills instead of voice_notes
  } = req.body;

  try {
    // Audit log — record every incoming sync regardless of outcome
    await pool.query(
      `INSERT INTO sync_received_log (source, event_type, payload)
       VALUES ('ivr', $1, $2)`,
      [action || 'unknown', JSON.stringify(req.body)]
    );

    // 1. Find internal user_id from phone (stored with or without +1)
    const dbUserId = await findUserIdByPhone(userId);
    const slotNum = parseInt(slotNumber, 10) || null;
    const isWill = type === 'will' || type === 'voiceWill';
    const archiveFromPhone = () => archiveDeletedFromPhone(voiceMessage, { kind: isWill ? 'voice-will' : 'voice-note', userId: dbUserId || userId });
    if (!dbUserId) {
      if (action === 'delete') archiveFromPhone();   // phone-only customer: no app account to update
      return res.status(404).json({ success: false, error: 'User not found' });
    }

    if (action === 'delete') {
      if (isWill) {
        await pool.query(
          `UPDATE voice_wills SET deleted_at = NOW() WHERE user_id = $1 AND will_slot_number = $2 AND deleted_at IS NULL`,
          [dbUserId, slotNum]
        );
      } else {
        // Soft delete (kept for records, like every other delete). Match the recording itself, or the
        // keypad slot — notes made in the app have a different recording address on the phone line.
        const deleteResult = await pool.query(
          `UPDATE voice_notes SET deleted_at = NOW()
           WHERE user_id = $1 AND deleted_at IS NULL
             AND (($2::text IS NOT NULL AND s3_key = $2)
               OR ($3::int IS NOT NULL AND (ivr_slot_number = $3 OR (ivr_slot_number IS NULL AND slot_number = $3))))
           RETURNING id`,
          [dbUserId, voiceMessage || null, slotNum]
        );
        if (deleteResult.rowCount === 0) {
          console.warn(`No voice note found to delete for user ${userId}, slot ${slotNum}`);
        }
      }
      archiveFromPhone();
    } else if (action === 'create' || action === 'update') {
      // If IVR explicitly marks this slot as a will, route to voice_wills
      if (isWill) {
        const isTwilioSid = voiceMessage &&
          typeof voiceMessage === 'string' &&
          voiceMessage.startsWith('RE') &&
          voiceMessage.length > 30 &&
          !voiceMessage.includes('/') &&
          !voiceMessage.includes('http');

        const s3KeyValue         = isTwilioSid ? null : (voiceMessage || null);
        const twilioRecordingSid = isTwilioSid ? voiceMessage : null;

        const existingWill = await pool.query(
          `SELECT id FROM voice_wills WHERE user_id = $1 AND will_slot_number = $2 AND deleted_at IS NULL`,
          [dbUserId, slotNum]
        );

        if (existingWill.rows.length === 0) {
          await pool.query(
            `INSERT INTO voice_wills (user_id, will_slot_number, s3_key, twilio_recording_sid, source, created_at)
             VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING`,
            [dbUserId, slotNum, s3KeyValue, twilioRecordingSid, source, createdAt || new Date()]
          );
        } else {
          await pool.query(
            `UPDATE voice_wills SET s3_key = $1, twilio_recording_sid = $2
             WHERE user_id = $3 AND will_slot_number = $4 AND deleted_at IS NULL`,
            [s3KeyValue, twilioRecordingSid, dbUserId, slotNum]
          );
        }
      } else {
        // Idempotency check: skip INSERT if a note with the same s3_key already exists
        const existingNote = await pool.query(
          `SELECT id FROM voice_notes WHERE user_id = $1 AND s3_key = $2`,
          [dbUserId, voiceMessage]
        );

        if (existingNote.rows.length > 0) {
          console.log(`Duplicate sync-slot ignored: user ${userId}, s3_key ${voiceMessage}`);
        } else {
          // A deleted note (kept for records) may still hold this slot number: free it so the new
          // recording gets its own row instead of overwriting the old one
          if (slotNum) {
            await pool.query(
              `UPDATE voice_notes SET slot_number = NULL, ivr_slot_number = NULL
               WHERE user_id = $1 AND deleted_at IS NOT NULL AND (slot_number = $2 OR ivr_slot_number = $2)`,
              [dbUserId, slotNum]
            );
          }
          await pool.query(
            `INSERT INTO voice_notes (
               user_id, slot_number, title, description,
               s3_key, s3_bucket, recording_url,
               file_size_bytes, duration_seconds, created_at, source, ivr_slot_number
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $2)
             ON CONFLICT (user_id, slot_number) DO UPDATE SET
               title         = EXCLUDED.title,
               description   = EXCLUDED.description,
               s3_key        = EXCLUDED.s3_key,
               recording_url = EXCLUDED.recording_url,
               source        = EXCLUDED.source,
               ivr_slot_number = EXCLUDED.ivr_slot_number,
               updated_at    = NOW()`,
            [
              dbUserId,
              slotNum,
              `Voice Note ${slotNumber || '(imported)'}`,
              null,
              voiceMessage,
              'suretalk-voicenotes-prod',
              voiceMessage,
              0,
              0,
              createdAt || new Date(),
              source
            ]
          );
        }
      }
    } else if (action === 'updateContact') {
      if (isWill) {
        await pool.query(
          `UPDATE voice_wills SET contact_phone = $1
           WHERE user_id = $2 AND will_slot_number = $3 AND deleted_at IS NULL`,
          [contact || null, dbUserId, slotNum]
        );
      } else {
        // Voice-note slot: point the note at the contact with this number (added to contacts if new)
        const note = (await pool.query(
          `SELECT id FROM voice_notes
           WHERE user_id = $1 AND deleted_at IS NULL AND (ivr_slot_number = $2 OR (ivr_slot_number IS NULL AND slot_number = $2))
           ORDER BY created_at DESC LIMIT 1`,
          [dbUserId, slotNum]
        )).rows[0];
        if (!note) {
          return res.status(404).json({ success: false, error: 'Voice note not found for this slot' });
        }
        let contactId = null;
        if (contact) {
          const found = await pool.query(
            `SELECT id FROM contacts WHERE user_id = $1 AND regexp_replace(phone, '[^0-9]', '', 'g') = ANY($2) LIMIT 1`,
            [dbUserId, phoneDigitVariants(contact)]
          );
          contactId = found.rows[0]?.id || (await pool.query(
            `INSERT INTO contacts (user_id, name, phone) VALUES ($1, $2, $2) RETURNING id`,
            [dbUserId, contact]
          )).rows[0].id;
        }
        await pool.query('UPDATE voice_notes SET contact_id = $1 WHERE id = $2', [contactId, note.id]);
      }
    } else {
      return res.status(400).json({ success: false, error: 'Invalid action' });
    }

    res.status(200).json({ success: true });
  } catch (err) {
    console.error('Sync slot error:', err);
    res.status(500).json({ success: false });
  }
});

// Receive schedule created from IVR
// Phone menu "my scheduled messages": the messages this person scheduled IN THE APP (the phone line adds
// them to its own list). Same shape as the phone line's items; ids start with "app-" so its cancel step
// knows to send them back here.
app.get('/api/sync/schedules', syncAuth, async (req, res) => {
  try {
    const dbUserId = await findUserIdByPhone(req.query.userId);
    if (!dbUserId) return res.status(404).json({ success: false, error: 'User not found' });
    const r = await pool.query(
      `SELECT sm.id, sm.scheduled_for, sm.recipient_phone, sm.recipient_email, sm.delivery_method,
              c.name AS contact_name, vn.s3_key, vn.s3_bucket, vn.source, vn.twilio_recording_sid
       FROM scheduled_messages sm
       LEFT JOIN contacts c ON c.id = sm.recipient_contact_id
       LEFT JOIN voice_notes vn ON vn.id = sm.voice_note_id
       WHERE sm.user_id = $1 AND sm.delivery_status = 'scheduled' AND sm.scheduled_for > NOW()
         AND COALESCE(sm.metadata->>'source', 'app') <> 'ivr'
       ORDER BY sm.scheduled_for`,
      [dbUserId]
    );
    const { resolveIvrPlaybackUrl } = require('./utils/resolveAudioUrl');
    const schedules = r.rows.map(m => ({
      scheduleId: `app-${m.id}`,
      recordingSid: `app-${m.id}`,
      contact: m.recipient_phone || m.recipient_email || '',
      contactName: m.contact_name || null,
      audioUrl: m.s3_key ? resolveIvrPlaybackUrl(m) : null,
      scheduledFor: new Date(m.scheduled_for).toISOString(),
      type: 'voiceMessage',
      source: 'app',
      deliveryMethod: m.delivery_method,
    }));
    res.json({ success: true, count: schedules.length, schedules });
  } catch (err) {
    console.error('List app schedules for phone line failed:', err.message);
    res.status(500).json({ success: false, error: 'Failed to list scheduled messages' });
  }
});

// Phone menu "delete this voice note": is a scheduled message still due to send this recording?
//   { userId, recording }                 answers how many
//   { userId, recording, cancel: true }   the caller confirmed: cancels them
//   + willSlotNumber                      "delete this Legacy Statement": also answers whether it was already
//                                         delivered (then nothing is cancelled, and the phone line keeps it)
app.post('/api/sync/recording-schedules', syncAuth, async (req, res) => {
  const { userId, recording, cancel, willSlotNumber } = req.body;
  if (!userId || !recording) return res.status(400).json({ success: false, error: 'Missing userId or recording' });
  try {
    const dbUserId = await findUserIdByPhone(userId);
    if (dbUserId && willSlotNumber) {
      const w = (await pool.query(
        `SELECT is_released, release_state FROM voice_wills
         WHERE user_id = $1 AND will_slot_number = $2 AND deleted_at IS NULL
         ORDER BY created_at DESC LIMIT 1`,
        [dbUserId, Number(willSlotNumber)]
      )).rows[0];
      if (w && (w.is_released || ['released', 'releasing'].includes(w.release_state))) {
        return res.json({ success: true, released: true, count: 0, cancelled: false });
      }
    }
    let voiceNoteId = null;
    if (dbUserId) {
      const wanted = recordingKey(recording);
      const notes = await pool.query(
        'SELECT id, s3_key, twilio_recording_sid FROM voice_notes WHERE user_id = $1 AND deleted_at IS NULL',
        [dbUserId]
      );
      voiceNoteId = notes.rows.find(n => [n.s3_key, n.twilio_recording_sid].some(v => v && recordingKey(v) === wanted))?.id || null;
    }
    const messages = await findDependentMessages({ userId: dbUserId, phone: userId, voiceNoteId, recordings: [recording] });
    if (cancel === true) await cancelDependentMessages(messages, userId);
    res.json({ success: true, released: false, count: messages.length, cancelled: cancel === true });
  } catch (err) {
    console.error('Recording schedules check failed:', err.message);
    res.status(502).json({ success: false, error: 'Could not check scheduled messages' });
  }
});

// Cancellations and delivery results from the phone line (Phase 3 Part C):
//   { action: 'cancel', appScheduleId }        a caller cancelled an app-scheduled message on the phone menu
//   { action: 'cancel', scheduleId }           a phone-scheduled message was cancelled on the phone line
//   { action: 'status', scheduleId, status: 'delivered' | 'failed', error }   the phone line sent (or failed) it
async function handlePhoneScheduleUpdate(req, res) {
  const { action, scheduleId, appScheduleId, status, error, userId } = req.body;
  pool.query(`INSERT INTO sync_received_log (source, event_type, payload) VALUES ('ivr', $1, $2)`,
    [`schedule_${action}`, JSON.stringify(req.body)]).catch(() => {});

  if (action === 'cancel' && appScheduleId) {
    const id = String(appScheduleId).replace(/^app-/, '');
    if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(404).json({ success: false, error: 'Scheduled message not found' });
    const owner = await findUserIdByPhone(userId);
    const m = (await pool.query('SELECT id, user_id, delivery_status FROM scheduled_messages WHERE id = $1', [id])).rows[0];
    if (!m || !owner || m.user_id !== owner) return res.status(404).json({ success: false, error: 'Scheduled message not found' });
    if (m.delivery_status !== 'scheduled') {
      return res.status(409).json({ success: false, error: `Already ${m.delivery_status}` });
    }
    await pool.query(
      `UPDATE scheduled_messages SET delivery_status = 'cancelled', cancelled_at = NOW(), updated_at = NOW(),
              metadata = COALESCE(metadata, '{}'::jsonb) || '{"cancelledVia":"phone"}'::jsonb
       WHERE id = $1 AND delivery_status = 'scheduled'`,
      [id]
    );
    return res.json({ success: true });
  }

  //   { action: 'reschedule', appScheduleId | scheduleId, userId, year, month, day, hour, tz, lang }
  //   a caller changed the date on the phone menu; the answer's `say` is read out to them
  if (action === 'reschedule') {
    const { status: code, ...result } = await rescheduleFromPhone(req.body, findUserIdByPhone);
    return res.status(code).json(result);
  }

  if (!scheduleId) return res.status(400).json({ success: false, error: 'Missing scheduleId' });
  if (action === 'cancel') {
    const r = await pool.query(
      `UPDATE scheduled_messages SET delivery_status = 'cancelled', cancelled_at = NOW(), updated_at = NOW()
       WHERE metadata->>'ivrScheduleId' = $1 AND delivery_status NOT IN ('delivered', 'failed', 'cancelled')
       RETURNING id`,
      [scheduleId]
    );
    return res.status(r.rowCount ? 200 : 404).json({ success: !!r.rowCount, ...(r.rowCount ? {} : { error: 'Scheduled message not found' }) });
  }
  if (action === 'status' && (status === 'delivered' || status === 'failed')) {
    const r = await pool.query(
      `UPDATE scheduled_messages
       SET delivery_status = $2::text,
           delivered_at = CASE WHEN $2::text = 'delivered' THEN NOW() ELSE delivered_at END,
           failed_at = CASE WHEN $2::text = 'failed' THEN NOW() ELSE failed_at END,
           error_message = CASE WHEN $2::text = 'failed' THEN $3 ELSE error_message END,
           delivery_attempts = COALESCE(delivery_attempts, 0) + 1, last_attempt_at = NOW(), updated_at = NOW()
       WHERE metadata->>'ivrScheduleId' = $1 AND delivery_status NOT IN ('cancelled')
       RETURNING id`,
      [scheduleId, status, error ? String(error).slice(0, 500) : null]
    );
    return res.status(r.rowCount ? 200 : 404).json({ success: !!r.rowCount, ...(r.rowCount ? {} : { error: 'Scheduled message not found' }) });
  }
  return res.status(400).json({ success: false, error: 'Invalid action' });
}

app.post('/api/sync/schedule', syncAuth, async (req, res) => {
  if (req.body?.action === 'cancel' || req.body?.action === 'status' || req.body?.action === 'reschedule') {
    return handlePhoneScheduleUpdate(req, res).catch(err => {
      console.error('Phone schedule update failed:', err.message);
      res.status(500).json({ success: false, error: 'Failed to update scheduled message' });
    });
  }
  const {
    scheduleId,
    userId: ivrUserId,   // phone number from IVR
    recordingSid,
    contact,
    scheduledFor,
    type,
    slotNumber,
    source = 'ivr',
    createdAt
  } = req.body;

  if (!scheduleId || !ivrUserId || !scheduledFor) {
    return res.status(400).json({ success: false, error: 'Missing required fields' });
  }

  try {
    // Audit log
    await pool.query(
      `INSERT INTO sync_received_log (source, event_type, payload)
       VALUES ('ivr', 'create_schedule', $1)`,
      [JSON.stringify(req.body)]
    );

    // Find the internal user by phone number (stored with or without +1)
    const foundId = await findUserIdByPhone(ivrUserId);
    const userResult = { rows: foundId ? [{ id: foundId }] : [] };

    if (userResult.rows.length === 0) {
      console.warn(`Sync schedule: user not found for phone ${ivrUserId}`);
      return res.status(404).json({ success: false, error: 'User not found' });
    }

    const dbUserId = userResult.rows[0].id;

    // Idempotency check — skip if already synced
    const existingCheck = await pool.query(
      `SELECT id FROM scheduled_messages
       WHERE metadata->>'ivrScheduleId' = $1`,
      [scheduleId]
    );

    if (existingCheck.rows.length > 0) {
      console.log(`Schedule ${scheduleId} already synced, skipping`);
      return res.status(200).json({ success: true, message: 'Already synced' });
    }

    // Find the voice note by Twilio recording SID
    let voiceNoteId = null;
    if (recordingSid) {
      const noteResult = await pool.query(
        `SELECT id FROM voice_notes
         WHERE (twilio_recording_sid = $1 OR s3_key = $1)
         AND user_id = $2
         AND deleted_at IS NULL`,
        [recordingSid, dbUserId]
      );
      if (noteResult.rows.length > 0) {
        voiceNoteId = noteResult.rows[0].id;
      }
    }

    // Insert into scheduled_messages
    await pool.query(
      `INSERT INTO scheduled_messages (
        user_id, voice_note_id, recipient_phone,
        delivery_method, scheduled_for, delivery_status,
        metadata, created_at
      ) VALUES ($1, $2, $3, $4, $5, 'scheduled', $6, $7)
      ON CONFLICT DO NOTHING`,
      [
        dbUserId,
        voiceNoteId,
        contact || null,
        'phone',
        new Date(scheduledFor),
        JSON.stringify({
          ivrScheduleId: scheduleId,
          source: 'ivr',
          type: type || 'voice',
          slotNumber,
          recordingSid,
          syncedAt: new Date().toISOString()
        }),
        createdAt ? new Date(createdAt) : new Date()
      ]
    );

    console.log(`Schedule ${scheduleId} synced to app for user ${dbUserId}`);
    res.status(200).json({ success: true });

  } catch (err) {
    console.error('Sync schedule error:', err);
    res.status(500).json({ success: false, error: 'Failed to sync schedule' });
  }
});

// Receive voice will creation/deletion from IVR
app.post('/api/sync/will', syncAuth, async (req, res) => {
  const {
    userId,           // phone number from IVR
    willSlotNumber,   // will slot number
    voiceMessage,     // S3 key or recording SID
    contact,          // contact phone number
    action,           // 'create' or 'delete'
    createdAt,
    source = 'ivr'
  } = req.body;

  if (!userId || !action) {
    return res.status(400).json({ success: false, error: 'Missing userId or action' });
  }

  try {
    // 1. Find the user by phone number (stored with or without +1). A phone customer whose sign-up
    //    record never reached the website gets it now (same no-password record a phone sign-up makes).
    let dbUserId = await findUserIdByPhone(userId);
    if (!dbUserId && action !== 'delete') {
      dbUserId = await willRelease.ensurePhoneAccount(userId).catch(err => {
        console.warn('Phone account safety net failed:', err.message);
        return null;
      });
    }
    if (!dbUserId) {
      // Phone-only customer: no app account to update, but the recording is still archived
      if (action === 'delete') archiveDeletedFromPhone(voiceMessage, { kind: 'voice-will', userId });
      return res.status(404).json({ success: false, error: 'User not found' });
    }

    pool.query(
      `INSERT INTO sync_received_log (source, event_type, payload) VALUES ('ivr', $1, $2)`,
      [action || 'unknown', JSON.stringify(req.body)]
    ).catch(err => console.warn('Will audit log error:', err.message));

    if (action === 'create' || action === 'update') {
      // Detect whether voiceMessage is a Twilio Recording SID or a URL/S3 key
      const isTwilioSid = voiceMessage &&
        typeof voiceMessage === 'string' &&
        voiceMessage.startsWith('RE') &&
        voiceMessage.length > 30 &&
        !voiceMessage.includes('/') &&
        !voiceMessage.includes('http');

      const s3KeyValue            = isTwilioSid ? null : (voiceMessage || null);
      const twilioRecordingSid    = isTwilioSid ? voiceMessage : null;
      const twilioSyncStatus      = isTwilioSid ? 'synced' : 'pending';

      // (The old "self-heal" that rewrote voice_wills on every phone will is now migration 022, run once.)

      // Check if will already exists (idempotency)
      const existing = await pool.query(
        `SELECT id FROM voice_wills
         WHERE user_id = $1 AND will_slot_number = $2 AND deleted_at IS NULL`,
        [dbUserId, willSlotNumber]
      );

      if (existing.rows.length > 0) {
        // Already exists — update it
        await pool.query(
          `UPDATE voice_wills
           SET s3_key = $1,
               twilio_recording_sid = $2,
               twilio_sync_status = $3,
               contact_phone = $4
           WHERE user_id = $5 AND will_slot_number = $6 AND deleted_at IS NULL`,
          [s3KeyValue, twilioRecordingSid, twilioSyncStatus, contact, dbUserId, willSlotNumber]
        );
      } else {
        // Insert new will
        const inserted = await pool.query(
          `INSERT INTO voice_wills
            (user_id, will_slot_number, s3_key, twilio_recording_sid, twilio_sync_status,
             contact_phone, source, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT DO NOTHING
           RETURNING *`,
          [dbUserId, willSlotNumber, s3KeyValue, twilioRecordingSid, twilioSyncStatus,
           contact, source, createdAt || new Date()]
        );
        // Automatic release (only when switched on for this account): 6 months from today by default.
        // The caller hears the date in the wills menu and can change it with "schedule a will".
        if (inserted.rows[0]) await willRelease.setUpNewWill(inserted.rows[0], { channel: 'phone' });
      }

    } else if (action === 'delete') {
      await pool.query(
        `UPDATE voice_wills 
         SET deleted_at = NOW()
         WHERE user_id = $1 AND will_slot_number = $2 AND deleted_at IS NULL`,
        [dbUserId, willSlotNumber]
      );
      archiveDeletedFromPhone(voiceMessage, { kind: 'voice-will', userId: dbUserId });

    } else {
      return res.status(400).json({ success: false, error: 'Invalid action' });
    }

    res.status(200).json({ success: true });

  } catch (err) {
    console.error('Sync will error:', err);
    res.status(500).json({ success: false, error: 'Internal error' });
  }
});

// Phone line ↔ automatic will release. The release date lives here; the phone line reads and sets it.
//   { userId, willSlotNumber, action: 'status' }                       -> what the wills menu says
//   { userId, willSlotNumber, action: 'set_date', releaseDate (UTC) }  -> "schedule a will" on the phone
// { handled: false } means the will is not on the automatic rules: the phone line carries on as before.
app.post('/api/sync/will-release', syncAuth, async (req, res) => {
  const { userId, willSlotNumber, action, releaseDate } = req.body || {};
  const es = String(req.body?.lang || '').toLowerCase().startsWith('es');
  try {
    if (!willRelease.isEnabled() || !userId || !willSlotNumber) return res.json({ handled: false });
    const dbUserId = await findUserIdByPhone(userId);
    if (!dbUserId) return res.json({ handled: false });
    const r = await pool.query(
      `SELECT vw.*, u.will_test_account FROM voice_wills vw JOIN users u ON u.id = vw.user_id
       WHERE vw.user_id = $1 AND vw.will_slot_number = $2 AND vw.deleted_at IS NULL AND vw.admin_removed_at IS NULL
       ORDER BY vw.created_at DESC LIMIT 1`,
      [dbUserId, Number(willSlotNumber)]);
    const will = r.rows[0];
    if (!will || will.release_flow !== 'auto') return res.json({ handled: false });

    // What the caller hears (English or Spanish)
    const when = (w) => new Date(w.release_date).toLocaleDateString(es ? 'es-US' : 'en-US',
      { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone: willRelease.tzOf(w) });
    const spoken = (w) => {
      if (w.is_released || w.release_state === 'released') return es ? 'Esta declaración de legado ya fue entregada.' : 'This Legacy Statement has already been released.';
      if (w.release_state === 'paused') return es ? 'Esta declaración de legado está en espera mientras nuestro equipo la revisa.' : 'This Legacy Statement is on hold while our team looks into it.';
      return es
        ? `Está programada para entregarse el ${when(w)}. Para cambiar la fecha, elija programar una declaración de legado en el menú principal.`
        : `It is set to be released on ${when(w)}. To change the date, choose schedule a Legacy Statement from the main menu.`;
    };

    // Trusted contact, read out digit by digit ("ending in 4 5 6 7")
    const ending = (p) => String(p || '').replace(/\D/g, '').slice(-4).split('').join(' ');
    const trustedText = (w) => (w.trusted_phone
      ? (es ? `Su contacto de confianza es el número que termina en ${ending(w.trusted_phone)}.` : `Your trusted contact is the number ending in ${ending(w.trusted_phone)}.`)
      : (es ? 'Todavía no tiene un contacto de confianza.' : 'You do not have a trusted contact yet.'));

    if (action === 'status') {
      const short = will.is_released || will.release_state === 'released' || will.release_state === 'paused' ? spoken(will)
        : (es ? `Su declaración de legado se entregará el ${when(will)}, a menos que la aplace. Le llamaremos 3 días antes.` : `Your Legacy Statement is set to be released on ${when(will)}, unless you postpone it. We will call you 3 days before.`);
      return res.json({ handled: true, releaseDate: will.release_date, releaseText: spoken(will), releaseShort: short,
        hasTrusted: !!will.trusted_phone, trustedText: trustedText(will) });
    }

    // Trusted contact set on a call: their number from the keypad, their name as a recording
    if (action === 'set_trusted' || action === 'remove_trusted') {
      if (will.is_released || ['released', 'releasing'].includes(will.release_state)) {
        return res.json({ handled: true, ok: false, error: 'ALREADY_RELEASED',
          releaseText: es ? 'Esta declaración de legado ya fue entregada.' : 'This Legacy Statement has already been released.' });
      }
      let phone = null, recording = null;
      if (action === 'set_trusted') {
        const d = String(req.body.trustedPhone || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
        const own = String(userId).replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
        if (d.length !== 10) {
          return res.json({ handled: true, ok: false, error: 'BAD_PHONE',
            releaseText: es ? 'No se guardó. Ese número no tiene 10 dígitos.' : 'That was not saved. The number must have 10 digits.' });
        }
        if (d === own) {
          return res.json({ handled: true, ok: false, error: 'OWN_PHONE',
            releaseText: es ? 'No se guardó. Su contacto de confianza debe ser otra persona.' : 'That was not saved. Your trusted contact must be someone else.' });
        }
        phone = `+1${d}`;
        recording = /^RE[0-9a-f]{32}$/i.test(String(req.body.nameRecordingSid || '')) ? req.body.nameRecordingSid : null;
      }
      const upd = await pool.query(
        `UPDATE voice_wills SET trusted_phone = $2, trusted_name = NULL, trusted_email = NULL, trusted_name_recording = $3,
                trusted_postpones_in_row = 0, updated_at = CURRENT_TIMESTAMP
         WHERE id = $1 AND release_flow = 'auto' RETURNING *`,
        [will.id, phone, recording]);
      await willRelease.logEvent(null, will.id, 'trusted_changed', 'owner', 'phone',
        { details: { removed: !phone, nameRecorded: !!recording } });
      const w = upd.rows[0] || will;
      return res.json({ handled: true, ok: true, hasTrusted: !!w.trusted_phone,
        releaseText: phone
          ? (es ? `Listo. Guardamos su contacto de confianza, el número que termina en ${ending(phone)}.` : `Done. Your trusted contact is saved: the number ending in ${ending(phone)}.`)
          : (es ? 'Listo. Quitamos su contacto de confianza.' : 'Done. Your trusted contact was removed.') });
    }

    if (action === 'set_date') {
      const result = await willRelease.changeReleaseDate(will.id, { newDate: releaseDate, by: 'owner', channel: 'phone' });
      if (!result.ok) {
        const why = (es
          ? { TOO_SOON: 'No se cambió la fecha. Elija una fecha con al menos 4 días de anticipación.', ALREADY_RELEASED: 'Esta declaración de legado ya fue entregada.', BAD_DATE: 'No se cambió la fecha. La fecha no es válida.', TOO_FAR: 'No se cambió la fecha. Elija una fecha dentro de los próximos 10 años.' }
          : { TOO_SOON: 'The date was not changed. Please choose a date at least 4 days from today.', ALREADY_RELEASED: 'This Legacy Statement has already been released.', BAD_DATE: 'The date was not changed. That date is not valid.', TOO_FAR: 'The date was not changed. Please choose a date within the next 10 years.' })[result.error];
        return res.json({ handled: true, ok: false, error: result.error,
          releaseText: why || (es ? 'No se pudo cambiar la fecha. Inténtelo de nuevo.' : 'The date could not be changed. Please try again.') });
      }
      const w = { ...will, ...result.will };
      return res.json({ handled: true, ok: true, releaseDate: result.will.release_date,
        releaseText: es ? `Listo. Su declaración de legado ahora se entregará el ${when(w)}.` : `Done. Your Legacy Statement is now set to be released on ${when(w)}.` });
    }
    res.status(400).json({ handled: false, error: 'Invalid action' });
  } catch (err) {
    console.error('Phone will release sync failed:', err.message);
    res.status(500).json({ handled: false, error: 'Internal error' });
  }
});

// Receive credential update (PIN change or ID change) from IVR
app.post('/api/sync/credential', syncAuth, async (req, res) => {
  const { userId, oldUserId, requiresPinReset, action } = req.body;

  if (action !== 'update_credentials') {
    return res.status(400).json({ success: false, error: 'Invalid action' });
  }

  try {
    await pool.query(
      `INSERT INTO sync_received_log (source, event_type, payload) VALUES ('ivr', $1, $2)`,
      [action, JSON.stringify(req.body)]
    );

    // If userId changed (oldUserId provided and different), update phone
    if (oldUserId && oldUserId !== userId) {
      await pool.query(
        `UPDATE users SET phone = $1, requires_pin_reset = $2, updated_at = NOW() WHERE phone = $3`,
        [userId, requiresPinReset || false, oldUserId]
      );
    } else {
      // Only updating PIN flag (requires_pin_reset)
      await pool.query(
        `UPDATE users SET requires_pin_reset = $1, updated_at = NOW() WHERE phone = $2`,
        [requiresPinReset || false, userId]
      );
    }

    res.status(200).json({ success: true });
  } catch (err) {
    console.error('Sync credential error:', err);
    res.status(500).json({ success: false });
  }
});





// Proxy Twilio recording stream (for IVR recordings) — requires a signed link (see utils/audioSigning)
app.get('/api/audio/recording/:recordingSid', requireAudioSignature(req => `rec:${req.params.recordingSid}`, logger), async (req, res) => {
  const { recordingSid } = req.params;

  if (!recordingSid || !recordingSid.startsWith('RE')) {
    return res.status(400).json({ error: 'Invalid recording SID' });
  }

  try {
    const response = await axios({
      method: 'GET',
      url: signedEc2RecordingUrl(EC2_STREAM_URL, recordingSid, AUDIO_TTL.call),
      responseType: 'stream',
      timeout: 30000
    });

    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Accept-Ranges', 'bytes');
    response.data.pipe(res);

  } catch (error) {
    console.error('Audio proxy error:', error.message);
    res.status(500).json({ error: 'Failed to stream recording' });
  }
});

// Proxy S3 recording stream (for app recordings) — requires a signed link (see utils/audioSigning)
app.get('/api/audio/s3/:s3Key(*)', requireAudioSignature(req => `s3:${req.params.s3Key}`, logger), async (req, res) => {
  const { s3Key } = req.params;

  if (!s3Key) {
    return res.status(400).json({ error: 'Missing S3 key' });
  }

  try {
    const response = await axios({
      method: 'GET',
      url: signedEc2S3Url(EC2_STREAM_URL, s3Key, AUDIO_TTL.call),
      responseType: 'stream',
      timeout: 30000
    });

    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Accept-Ranges', 'bytes');
    response.data.pipe(res);

  } catch (error) {
    console.error('S3 audio proxy error:', error.message);
    res.status(500).json({ error: 'Failed to stream recording' });
  }
});

// Error handling middleware
app.use((err, req, res, next) => {
  logger.error({
    error: err.message,
    stack: err.stack,
    url: req.url,
    method: req.method
  });

  const statusCode = err.statusCode || 500;
  const message = process.env.NODE_ENV === 'production' && statusCode === 500
    ? 'Internal server error'
    : err.message;

  res.status(statusCode).json({
    success: false,
    error: message,
    ...(process.env.NODE_ENV === 'development' && { stack: err.stack })
  });
});

// 404 handler
app.use((req, res) => {
  res.status(404).json({
    success: false,
    error: 'Endpoint not found'
  });
});

// Database connection
const { pool } = require('./config/database');
pool.connect((err, client, release) => {
  if (err) {
    logger.error('Database connection error:', err);
    process.exit(1);
  }
  logger.info('✅ Database connected successfully');
  release();
});

// Start message scheduler (after logger is ready)
if (process.env.NODE_ENV === 'production' || process.env.ENABLE_SCHEDULER === 'true') {
  const { startScheduler } = require('./workers/messageScheduler');
  startScheduler();
  logger.info('Message scheduler started');

  const { startSyncOutboxWorker } = require('./workers/syncOutboxWorker');
  startSyncOutboxWorker();
  logger.info('Sync outbox worker started');

  // Nightly app ↔ phone-line comparison (runs once a night on one backend copy)
  const { startReconciler } = require('./workers/syncReconciler');
  startReconciler();
  logger.info('Sync reconciler started');

  // Automatic voice will release. Does nothing unless WILL_AUTO_RELEASE is 'test' or 'on'.
  const { startWillReleaseWorker } = require('./workers/willReleaseWorker');
  startWillReleaseWorker();
}

// Start server
const PORT = process.env.PORT || 5000;
const server = app.listen(PORT, () => {
  logger.info(`Server running on port ${PORT}`);
  logger.info(`Environment: ${process.env.NODE_ENV || 'development'}`);
});

// WebSocket server
const wss = new WebSocket.Server({ server });

wss.on('connection', (ws) => {
  console.log('New WebSocket connection');

  ws.on('message', (message) => {
    try {
      const data = JSON.parse(message);

      if (data.type === 'subscribe') {
        ws.subscriptions = ws.subscriptions || new Set();
        ws.subscriptions.add(data.data.channel);

        if (data.data.channel === 'storage') {
          sendStorageUpdate(ws, data.data.bucket);
        }
      } else if (data.type === 'unsubscribe') {
        if (ws.subscriptions) ws.subscriptions.delete(data.data.channel);
      }
    } catch (error) {
      console.error('WebSocket message error:', error);
    }
  });

  ws.on('close', () => {
    console.log('WebSocket connection closed');
  });
});

// Send storage updates
async function sendStorageUpdate(ws, bucket = null) {
  try {
    const query = bucket
      ? `SELECT s3_bucket, COUNT(*) as file_count, COALESCE(SUM(file_size_bytes),0) as total_bytes
         FROM voice_notes WHERE s3_bucket = $1 AND deleted_at IS NULL GROUP BY s3_bucket`
      : `SELECT s3_bucket, COUNT(*) as file_count, COALESCE(SUM(file_size_bytes),0) as total_bytes
         FROM voice_notes WHERE deleted_at IS NULL GROUP BY s3_bucket`;

    const params = bucket ? [bucket] : [];
    const result = await pool.query(query, params);

    const update = {
      type: 'storage_update',
      data: {
        timestamp: new Date().toISOString(),
        metrics: result.rows.map(row => ({
          bucket: row.s3_bucket,
          files: row.file_count,
          size: row.total_bytes,
          sizeGB: Math.round(row.total_bytes / (1024 * 1024 * 1024))
        })),
        bucket
      }
    };

    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(update));
  } catch (error) {
    console.error('Storage update error:', error);
  }
}

// Broadcast updates every 30 seconds
setInterval(() => {
  wss.clients.forEach(client => {
    if (client.readyState === WebSocket.OPEN && client.subscriptions?.has('storage')) {
      sendStorageUpdate(client);
    }
  });
}, 30000);

// Graceful shutdown
process.on('SIGTERM', () => {
  logger.info('SIGTERM signal received: closing HTTP server');
  server.close(() => {
    logger.info('HTTP server closed');
    pool.end(() => {
      logger.info('Database pool closed');
      process.exit(0);
    });
  });
});

module.exports = app;