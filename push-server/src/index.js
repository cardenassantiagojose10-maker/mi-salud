// Servidor de notificaciones push de Mi Salud (Cloudflare Worker + Durable Objects).
//
// La app calcula en el celular los proximos recordatorios (tomas y citas, ~30 dias) y los
// sube con POST /sync. Cada suscripcion tiene su propio Durable Object, que programa una
// alarma para la hora exacta del siguiente aviso y envia el push aunque la app este cerrada.
// Repite cada `repeatMin` minutos hasta que la toma se marque (desde la notificacion o la app).

import { DurableObject } from 'cloudflare:workers';
import { sendWebPush } from './webpush.js';

const MAX_BODY_BYTES = 512 * 1024;
const MAX_EVENTS = 2000;
const MAX_TESTS = 5;

function corsHeaders(env) {
  return {
    'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN || '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400'
  };
}

function json(env, data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders(env) }
  });
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function readJson(request) {
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) throw new Error('Cuerpo demasiado grande');
  return JSON.parse(text);
}

function isValidSubscription(sub, env) {
  // ALLOW_INSECURE_ENDPOINTS solo se usa en pruebas locales (wrangler dev --var ...)
  const okScheme = sub?.endpoint?.startsWith?.('https://') ||
    (env.ALLOW_INSECURE_ENDPOINTS === 'true' && sub?.endpoint?.startsWith?.('http://127.0.0.1'));
  return (
    sub &&
    typeof sub.endpoint === 'string' &&
    okScheme &&
    typeof sub.keys?.p256dh === 'string' &&
    typeof sub.keys?.auth === 'string'
  );
}

function cleanEvent(e) {
  if (!e || typeof e.key !== 'string' || !Number.isFinite(e.at)) return null;
  return {
    key: e.key.slice(0, 200),
    at: e.at,
    until: Number.isFinite(e.until) ? e.until : null,
    notBefore: Number.isFinite(e.notBefore) ? e.notBefore : 0,
    repeat: Boolean(e.repeat),
    title: String(e.title || 'Mi Salud').slice(0, 200),
    body: String(e.body || '').slice(0, 500),
    tag: String(e.tag || e.key).slice(0, 200),
    data: e.data && typeof e.data === 'object' ? e.data : {}
  };
}

function stub(env, subId) {
  return env.REMINDERS.get(env.REMINDERS.idFromName(subId));
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders(env) });

    try {
      if (request.method === 'GET' && url.pathname === '/') {
        return json(env, { ok: true, service: 'mi-salud-push' });
      }

      if (request.method === 'GET' && url.pathname === '/vapid-public-key') {
        if (!env.VAPID_PUBLIC_KEY) return json(env, { error: 'Falta configurar VAPID_PUBLIC_KEY' }, 500);
        return json(env, { publicKey: env.VAPID_PUBLIC_KEY });
      }

      if (request.method !== 'POST') return json(env, { error: 'No encontrado' }, 404);
      const body = await readJson(request);

      if (url.pathname === '/sync') {
        if (!isValidSubscription(body.subscription, env)) return json(env, { error: 'Suscripcion invalida' }, 400);
        const events = (Array.isArray(body.events) ? body.events : [])
          .slice(0, MAX_EVENTS)
          .map(cleanEvent)
          .filter(Boolean);
        const subId = await sha256Hex(body.subscription.endpoint);
        const result = await stub(env, subId).sync({
          subId,
          subscription: body.subscription,
          events,
          repeatMin: Math.max(0, Math.min(120, Number(body.repeatMin) || 0)),
          ackUrl: `${url.origin}/ack`
        });
        return json(env, { ok: true, subId, ...result });
      }

      if (typeof body.subId !== 'string' || !/^[0-9a-f]{64}$/.test(body.subId)) {
        return json(env, { error: 'subId invalido' }, 400);
      }

      if (url.pathname === '/ack') {
        const action = body.action === 'snooze' ? 'snooze' : 'take';
        const minutes = Math.max(1, Math.min(120, Number(body.minutes) || 10));
        await stub(env, body.subId).ack(String(body.key || ''), action, minutes);
        return json(env, { ok: true });
      }

      if (url.pathname === '/test') {
        const delaySec = Math.max(0, Math.min(600, Number(body.delaySec) || 0));
        const result = await stub(env, body.subId).scheduleTest(delaySec);
        return json(env, result, result.ok ? 200 : 404);
      }

      if (url.pathname === '/unsubscribe') {
        await stub(env, body.subId).unsubscribe();
        return json(env, { ok: true });
      }

      return json(env, { error: 'No encontrado' }, 404);
    } catch (err) {
      return json(env, { error: String(err?.message || err) }, 400);
    }
  }
};

/** Cuando toca enviar (o reenviar) un evento, o null si ya no toca. */
function dueAt(e, rt, repeatMin, now) {
  if (rt.acked[e.key]) return null;
  if (e.until && now > e.until) return null;
  const lastSent = rt.sent[e.key] || 0;
  const snoozedUntil = Math.max(rt.snoozed[e.key] || 0, e.notBefore || 0);
  let due;
  if (!lastSent) due = Math.max(e.at, snoozedUntil);
  else if (snoozedUntil > lastSent) due = snoozedUntil;
  else if (e.repeat && repeatMin > 0) due = lastSent + repeatMin * 60 * 1000;
  else return null;
  if (e.until && due > e.until) return null;
  return due;
}

export class ReminderScheduler extends DurableObject {
  async load() {
    const m = await this.ctx.storage.get(['sub', 'events', 'tests', 'repeatMin', 'rt', 'subId', 'ackUrl']);
    return {
      sub: m.get('sub'),
      events: m.get('events') || [],
      tests: m.get('tests') || [],
      repeatMin: m.get('repeatMin') || 0,
      rt: m.get('rt') || { sent: {}, acked: {}, snoozed: {} },
      subId: m.get('subId'),
      ackUrl: m.get('ackUrl')
    };
  }

  async reschedule(s, now = Date.now()) {
    let next = null;
    for (const e of [...s.events, ...s.tests]) {
      const due = dueAt(e, s.rt, s.repeatMin, now);
      if (due !== null && (next === null || due < next)) next = due;
    }
    if (next === null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(Math.max(next, now + 1000));
    return next;
  }

  async sync({ subId, subscription, events, repeatMin, ackUrl }) {
    const s = await this.load();
    // Conserva el estado de envio solo para los eventos que siguen existiendo
    const keys = new Set(events.map((e) => e.key));
    const prune = (obj) => Object.fromEntries(Object.entries(obj).filter(([k]) => keys.has(k)));
    s.rt = { sent: prune(s.rt.sent), acked: prune(s.rt.acked), snoozed: prune(s.rt.snoozed) };
    // Si cambio el endpoint (navegador renovo la suscripcion), el estado viejo no aplica
    if (s.sub && s.sub.endpoint !== subscription.endpoint) s.rt = { sent: {}, acked: {}, snoozed: {} };
    Object.assign(s, { sub: subscription, events, repeatMin, subId, ackUrl });
    await this.ctx.storage.put({ sub: s.sub, events: s.events, repeatMin, rt: s.rt, subId, ackUrl });
    const next = await this.reschedule(s);
    return { events: events.length, nextAt: next };
  }

  async ack(key, action, minutes) {
    const s = await this.load();
    if (!s.sub) return;
    if (action === 'take') s.rt.acked[key] = Date.now();
    else s.rt.snoozed[key] = Date.now() + minutes * 60 * 1000;
    await this.ctx.storage.put('rt', s.rt);
    await this.reschedule(s);
  }

  async scheduleTest(delaySec) {
    const s = await this.load();
    if (!s.sub) return { ok: false, error: 'Suscripcion no encontrada; vuelve a conectar.' };
    const now = Date.now();
    const at = now + delaySec * 1000;
    const test = {
      key: `test|${now}`,
      at,
      until: at + 10 * 60 * 1000,
      notBefore: 0,
      repeat: false,
      title: '🔔 Prueba de Mi Salud',
      body: 'Si ves esto con la app cerrada, los recordatorios funcionan.',
      tag: `test-${now}`,
      data: {}
    };
    s.tests = [...s.tests.filter((t) => t.until > now), test].slice(-MAX_TESTS);
    await this.ctx.storage.put('tests', s.tests);
    await this.reschedule(s, now);
    return { ok: true, at };
  }

  async unsubscribe() {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  async alarm() {
    const s = await this.load();
    if (!s.sub) return;
    const now = Date.now();
    const vapid = {
      publicKey: this.env.VAPID_PUBLIC_KEY,
      privateKey: this.env.VAPID_PRIVATE_KEY,
      subject: this.env.VAPID_SUBJECT || 'https://github.com/'
    };

    for (const e of [...s.events, ...s.tests]) {
      const due = dueAt(e, s.rt, s.repeatMin, now);
      if (due === null || due > now + 1000) continue;

      const isRepeat = Boolean(s.rt.sent[e.key]);
      const title = isRepeat && e.repeat ? e.title.replace(/^⏰ Hora de tu medicamento/, '🔔 Sigue pendiente tu medicamento') : e.title;
      const payload = {
        title,
        body: e.body,
        tag: e.tag,
        data: { ...e.data, key: e.key, subId: s.subId, ackUrl: s.ackUrl }
      };
      if (e.data?.medId) {
        payload.actions = [
          { action: 'take', title: 'Ya me la tomé' },
          { action: 'snooze', title: 'En 10 min' }
        ];
      }

      let result;
      try {
        result = await sendWebPush(s.sub, payload, vapid, { ttl: 30 * 60 });
      } catch (err) {
        // Se marca como enviado igual, para no reintentar en bucle cada segundo
        console.error('push error', err);
        s.rt.sent[e.key] = now;
        continue;
      }
      if (result.gone) {
        // El navegador revoco la suscripcion: no tiene sentido seguir
        await this.unsubscribe();
        return;
      }
      if (!result.ok) console.error('push status', result.status);
      s.rt.sent[e.key] = now;
    }

    s.tests = s.tests.filter((t) => t.until > now && !s.rt.sent[t.key]);
    await this.ctx.storage.put({ rt: s.rt, tests: s.tests });
    await this.reschedule(s, now);
  }
}
