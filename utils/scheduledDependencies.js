// utils/scheduledDependencies.js — a scheduled message has no audio of its own: it plays a saved voice
// note or will. Before a recording is deleted, this finds the messages still waiting to send it, so the
// customer can be warned, and cancels them once the customer confirms.
const axios = require('axios');
const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, ScanCommand, UpdateCommand } = require('@aws-sdk/lib-dynamodb');
const { pool } = require('../config/database');

let doc;
const dynamo = () => {
  if (!doc) {
    doc = DynamoDBDocumentClient.from(new DynamoDBClient({
      region: process.env.IVR_AWS_REGION || 'eu-central-1',
      credentials: process.env.AWS_ACCESS_KEY_ID
        ? { accessKeyId: process.env.AWS_ACCESS_KEY_ID, secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY }
        : undefined,
      maxAttempts: 3,
    }));
  }
  return doc;
};

const phoneLineId = (phone) => {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length === 10 ? `+1${digits}` : `+${digits}`;
};

// The recording a link or id points at, without the link's signature
const recordingKey = (v) => String(v || '').split('?')[0].replace(/\/+$/, '').split('/').pop();

async function pendingOnPhoneLine(phone) {
  const items = [];
  let ExclusiveStartKey;
  do {
    const r = await dynamo().send(new ScanCommand({
      TableName: process.env.DYNAMO_SCHEDULES_TABLE || 'SCHEDULES',
      FilterExpression: 'userId = :u AND #s = :pending',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: { ':u': phoneLineId(phone), ':pending': 'PENDING' },
      ExclusiveStartKey,
    }));
    items.push(...(r.Items || []));
    ExclusiveStartKey = r.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
}

/**
 * Messages still waiting to send this recording, from the app and the phone line, each listed once.
 * Returns [{ id, ivrScheduleId, scheduledFor, recipient }].
 */
async function findDependentMessages({ userId, phone, voiceNoteId, recordings }) {
  const keys = new Set((recordings || []).filter(Boolean).map(recordingKey));
  const found = [];

  if (userId) {
    const r = await pool.query(
      `SELECT sm.id, sm.voice_note_id, sm.scheduled_for, sm.recipient_phone, sm.recipient_email, sm.metadata,
              c.name AS contact_name, vn.s3_key, vn.twilio_recording_sid
       FROM scheduled_messages sm
       LEFT JOIN contacts c ON c.id = sm.recipient_contact_id
       LEFT JOIN voice_notes vn ON vn.id = sm.voice_note_id
       WHERE sm.user_id = $1 AND sm.delivery_status = 'scheduled'`,
      [userId]
    );
    for (const m of r.rows) {
      const uses = (voiceNoteId && m.voice_note_id === voiceNoteId)
        || [m.metadata?.recordingSid, m.s3_key, m.twilio_recording_sid].some(v => v && keys.has(recordingKey(v)));
      if (uses) {
        found.push({
          id: m.id,
          ivrScheduleId: m.metadata?.ivrScheduleId || null,
          scheduledFor: new Date(m.scheduled_for).toISOString(),
          recipient: m.contact_name || m.recipient_phone || m.recipient_email || '',
        });
      }
    }
  }

  // Scheduled on a call and not yet copied to the app, or a customer with no app account
  try {
    const known = new Set(found.map(m => m.ivrScheduleId).filter(Boolean));
    for (const s of await pendingOnPhoneLine(phone)) {
      const uses = [s.recordingSid, s.audioUrl].some(v => v && keys.has(recordingKey(v)));
      if (uses && !known.has(s.scheduleId)) {
        found.push({ id: null, ivrScheduleId: s.scheduleId, scheduledFor: s.scheduledFor, recipient: s.contact || '' });
      }
    }
  } catch (err) {
    console.warn(`Could not read phone-line schedules: ${err.message}`);
  }
  return found.sort((a, b) => String(a.scheduledFor).localeCompare(String(b.scheduledFor)));
}

// Cancels a phone-scheduled message on the phone line. Returns the answer's status, or null if unreachable.
async function cancelOnPhoneLine(phone, ivrScheduleId) {
  if (!process.env.IVR_API_URL || !process.env.IVR_REQUEST_KEY) return null;
  try {
    const r = await axios.post(`${process.env.IVR_API_URL}/deleteScheduledMessage`,
      { key: process.env.IVR_REQUEST_KEY, userId: phone, scheduleId: ivrScheduleId, source: 'app' },
      { timeout: 8000, validateStatus: () => true });
    return r.status;
  } catch (err) {
    console.error('Phone line cancel failed:', err.message);
    return null;
  }
}

// The phone line sends a message once its saved time has passed, so moving it means changing that time.
// Returns false when the message is no longer waiting (already due, being sent, sent or cancelled).
async function rescheduleOnPhoneLine(ivrScheduleId, when) {
  const now = new Date().toISOString();
  try {
    await dynamo().send(new UpdateCommand({
      TableName: process.env.DYNAMO_SCHEDULES_TABLE || 'SCHEDULES',
      Key: { scheduleId: ivrScheduleId },
      UpdateExpression: 'SET scheduledFor = :when, rescheduledAt = :now',
      ConditionExpression: '#s = :pending AND scheduledFor > :now',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: { ':when': when.toISOString(), ':now': now, ':pending': 'PENDING' },
    }));
    return true;
  } catch (err) {
    if (err.name === 'ConditionalCheckFailedException') return false;
    throw err;
  }
}

const MIN_RESCHEDULE_MS = 5 * 60 * 1000;

/**
 * Changes the send time of a message scheduled by phone. The app's copy only keeps the new time if the
 * phone line accepted it, so the two can't disagree.
 */
async function reschedulePhoneMessage(req, res, message) {
  const closed = () => res.status(409).json({
    success: false,
    code: 'PHONE_SCHEDULE_CLOSED',
    error: "This message is already being sent or is no longer scheduled, so its time can't be changed.",
  });

  const when = new Date(req.body.scheduledFor);
  if (!req.body.scheduledFor || Number.isNaN(when.getTime())) {
    return res.status(400).json({ success: false, code: 'INVALID_DATE', error: 'Choose a valid date and time.' });
  }
  if (when.getTime() < Date.now() + MIN_RESCHEDULE_MS) {
    return res.status(400).json({ success: false, code: 'SCHEDULE_TOO_SOON', error: 'Choose a time at least 5 minutes from now.' });
  }
  if (message.delivery_status !== 'scheduled') return closed();

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const updated = await client.query(
      `UPDATE scheduled_messages SET scheduled_for = $1, updated_at = CURRENT_TIMESTAMP
       WHERE id = $2 AND user_id = $3 AND delivery_status = 'scheduled'
       RETURNING *`,
      [when, message.id, req.user.id]
    );
    if (updated.rowCount === 0) {
      await client.query('ROLLBACK');
      return closed();
    }

    let moved;
    try {
      moved = await rescheduleOnPhoneLine(message.metadata.ivrScheduleId, when);
    } catch (err) {
      console.error('Phone line reschedule failed:', err.message);
      await client.query('ROLLBACK');
      return res.status(502).json({
        success: false,
        code: 'PHONE_LINE_UNAVAILABLE',
        error: 'Could not reach the phone line, so the time was not changed. Try again in a moment.',
      });
    }
    if (!moved) {
      await client.query('ROLLBACK');
      return closed();
    }

    await client.query('COMMIT');
    return res.json({ success: true, message: 'Scheduled message updated successfully', data: updated.rows[0] });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// ── Changing the date on the phone menu ──────────────────────────────────────────────────────────────
// The caller keys in year, month, day and hour (24-hour clock) in their own time zone (the phone line's
// default is New York time, the same as when they schedule). Every answer carries `say`: the sentence the
// phone menu reads out, in the caller's language.
const MAX_RESCHEDULE_MS = 10 * 366 * 24 * 60 * 60 * 1000;

const zoneOffsetMs = (tz, t) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(t)).map(x => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - t;
};
// Local wall-clock time in `tz` → the real moment (summer time handled)
const localToUtc = (y, mo, d, h, tz) => {
  const guess = Date.UTC(y, mo - 1, d, h);
  let t = guess - zoneOffsetMs(tz, guess);
  t = guess - zoneOffsetMs(tz, t);
  return new Date(t);
};
const validZone = (tz) => {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
};

const RESCHEDULE_SAY = {
  en: {
    done: (w) => `Done. This message will now be sent on ${w}.`,
    invalid: 'That date is not valid. Please try again.',
    tooSoon: 'That time has already passed, or is less than 5 minutes away. Please choose a later time.',
    tooFar: 'Please choose a date within the next 10 years.',
    closed: "This message is already being sent or is no longer scheduled, so its date can't be changed.",
    error: 'Sorry, the date could not be changed right now. Please try again later.',
  },
  es: {
    done: (w) => `Listo. Este mensaje ahora se enviará el ${w}.`,
    invalid: 'Esa fecha no es válida. Inténtelo de nuevo.',
    tooSoon: 'Esa hora ya pasó o faltan menos de 5 minutos. Elija una hora posterior.',
    tooFar: 'Elija una fecha dentro de los próximos 10 años.',
    closed: 'Este mensaje ya se está enviando o ya no está programado, así que no se puede cambiar su fecha.',
    error: 'Lo sentimos, no se pudo cambiar la fecha en este momento. Inténtelo más tarde.',
  },
};

// "Tuesday, January 5, 2027 at 2 PM, Eastern time" / "martes, 5 de enero de 2027, a las 14:00, hora del Este"
function spokenDate(when, tz, lang) {
  const loc = lang === 'es' ? 'es-MX' : 'en-US';
  const day = new Intl.DateTimeFormat(loc, { timeZone: tz, weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }).format(when);
  const time = new Intl.DateTimeFormat(loc, lang === 'es'
    ? { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }
    : { timeZone: tz, hour: 'numeric', minute: '2-digit' }).format(when).replace(':00 ', ' ');
  const eastern = tz === 'America/New_York';
  return lang === 'es'
    ? `${day}, a las ${time}${eastern ? ', hora del Este' : ''}`
    : `${day} at ${time}${eastern ? ', Eastern time' : ''}`;
}

/**
 * A caller changed a scheduled message's date on the phone menu.
 *   body: { userId, appScheduleId ("app-<id>") or scheduleId (phone line id), year, month, day, hour, tz, lang }
 *   ownerOf(phone): the app account id for a phone number, or null
 * Returns { status, success, say, scheduledFor }.
 */
async function rescheduleFromPhone(body, ownerOf) {
  const lang = body.lang === 'es' ? 'es' : 'en';
  const S = RESCHEDULE_SAY[lang];
  const tz = body.tz && validZone(body.tz) ? body.tz : (process.env.IVR_DEFAULT_TIMEZONE || 'America/New_York');
  const answer = (status, success, say, extra = {}) => ({ status, success, say, ...extra });

  const [y, mo, d, h] = [body.year, body.month, body.day, body.hour].map(v => (/^\d{1,4}$/.test(String(v ?? '').trim()) ? +String(v).trim() : NaN));
  const realDay = y >= 2000 && mo >= 1 && mo <= 12 && d >= 1 && h >= 0 && h <= 23
    && new Date(Date.UTC(y, mo - 1, d)).getUTCDate() === d;
  if (!realDay) return answer(400, false, S.invalid, { code: 'INVALID_DATE' });

  const when = localToUtc(y, mo, d, h, tz);
  if (when.getTime() < Date.now() + MIN_RESCHEDULE_MS) return answer(400, false, S.tooSoon, { code: 'SCHEDULE_TOO_SOON' });
  if (when.getTime() > Date.now() + MAX_RESCHEDULE_MS) return answer(400, false, S.tooFar, { code: 'SCHEDULE_TOO_FAR' });
  const done = () => answer(200, true, S.done(spokenDate(when, tz, lang)), { scheduledFor: when.toISOString() });
  const closed = () => answer(409, false, S.closed, { code: 'PHONE_SCHEDULE_CLOSED' });

  // Scheduled in the app: the app sends it, so only the app's copy changes
  if (body.appScheduleId) {
    const id = String(body.appScheduleId).replace(/^app-/, '');
    if (!/^[0-9a-f-]{36}$/i.test(id)) return closed();
    const owner = await ownerOf(body.userId);
    if (!owner) return closed();
    const r = await pool.query(
      `UPDATE scheduled_messages SET scheduled_for = $1, updated_at = NOW(),
              metadata = COALESCE(metadata, '{}'::jsonb) || '{"rescheduledVia":"phone"}'::jsonb
       WHERE id = $2 AND user_id = $3 AND delivery_status = 'scheduled' AND scheduled_for > NOW()
       RETURNING id`,
      [when, id, owner]
    );
    return r.rowCount ? done() : closed();
  }

  // Scheduled on a call: the phone line sends it at its saved time, so that time changes first,
  // only if the message belongs to this caller and is still waiting.
  if (!body.scheduleId) return closed();
  const now = new Date().toISOString();
  try {
    await dynamo().send(new UpdateCommand({
      TableName: process.env.DYNAMO_SCHEDULES_TABLE || 'SCHEDULES',
      Key: { scheduleId: String(body.scheduleId) },
      UpdateExpression: 'SET scheduledFor = :when, rescheduledAt = :now',
      ConditionExpression: 'userId = :u AND #s = :pending AND scheduledFor > :now',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: { ':when': when.toISOString(), ':now': now, ':pending': 'PENDING', ':u': phoneLineId(body.userId) },
    }));
  } catch (err) {
    if (err.name === 'ConditionalCheckFailedException') return closed();
    console.error('Phone reschedule failed:', err.message);
    return answer(502, false, S.error, { code: 'PHONE_LINE_UNAVAILABLE' });
  }
  // The app's copy shows the new time too (none for callers without an app account)
  await pool.query(
    `UPDATE scheduled_messages SET scheduled_for = $1, updated_at = NOW()
     WHERE metadata->>'ivrScheduleId' = $2 AND delivery_status = 'scheduled'`,
    [when, String(body.scheduleId)]
  ).catch(err => console.error('App copy of phone reschedule not updated:', err.message));
  return done();
}

// Throws if a message can't be cancelled, so its recording is not deleted while it is still due to send
async function cancelDependentMessages(messages, phone) {
  for (const m of messages) {
    if (m.ivrScheduleId) {
      const status = await cancelOnPhoneLine(phone, m.ivrScheduleId);
      if (status !== 200 && status !== 404) throw new Error('PHONE_LINE_UNAVAILABLE');
    }
    if (m.id) {
      await pool.query(
        `UPDATE scheduled_messages
         SET delivery_status = 'cancelled', cancelled_at = NOW(), updated_at = NOW(),
             metadata = COALESCE(metadata, '{}'::jsonb) || '{"cancelledBecause":"recording deleted"}'::jsonb
         WHERE id = $1 AND delivery_status = 'scheduled'`,
        [m.id]
      );
    }
  }
}

/**
 * For the delete routes. Returns true when the delete may go ahead. Otherwise it has already answered:
 * 409 with the messages to warn about, or 502 if they could not be cancelled.
 * The customer confirms by repeating the delete with ?cancelScheduled=true.
 */
async function clearScheduledBeforeDelete(req, res, { voiceNoteId, recordings }) {
  const messages = await findDependentMessages({ userId: req.user.id, phone: req.user.phone, voiceNoteId, recordings });
  if (!messages.length) return true;
  if (req.query.cancelScheduled !== 'true') {
    res.status(409).json({
      success: false,
      code: 'HAS_SCHEDULED_MESSAGES',
      error: 'This recording is scheduled to be sent. Deleting it will cancel the scheduled message.',
      scheduled: messages.map(({ scheduledFor, recipient }) => ({ scheduledFor, recipient })),
    });
    return false;
  }
  try {
    await cancelDependentMessages(messages, req.user.phone);
    return true;
  } catch (err) {
    res.status(502).json({
      success: false,
      code: 'PHONE_LINE_UNAVAILABLE',
      error: 'Could not cancel the scheduled message right now, so nothing was deleted. Try again in a moment.',
    });
    return false;
  }
}

module.exports = { findDependentMessages, cancelDependentMessages, clearScheduledBeforeDelete, cancelOnPhoneLine, reschedulePhoneMessage, rescheduleFromPhone, recordingKey, spokenDate, localToUtc };
