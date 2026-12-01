// Genera un par de claves VAPID para el servidor de notificaciones.
// Uso: node generate-vapid.mjs
// Guarda la clave privada como secreto (wrangler secret put) y nunca la subas al repositorio.

const toB64url = (buf) => Buffer.from(buf).toString('base64url');

const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const publicKey = toB64url(await crypto.subtle.exportKey('raw', pair.publicKey));
const { d } = await crypto.subtle.exportKey('jwk', pair.privateKey);

console.log('VAPID_PUBLIC_KEY =', publicKey);
console.log('VAPID_PRIVATE_KEY =', d);
