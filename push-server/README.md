# Servidor de notificaciones de Mi Salud

Un navegador no puede mostrar notificaciones a la hora exacta con la app cerrada: el celular congela la página y su temporizador deja de correr. Este pequeño servidor (un Cloudflare Worker gratuito) resuelve eso con **Web Push**:

1. La app calcula en el celular las próximas tomas y citas (~30 días) y se las envía al servidor cada vez que cambian.
2. El servidor programa una alarma para la hora exacta de cada aviso y envía la notificación push al celular, aunque la app esté cerrada.
3. Si la toma no se marca, repite según el "modo insistente" (cada 5/10/15/30 min). Los botones **Ya me la tomé** y **En 10 min** de la notificación funcionan sin abrir la app.

Cada suscripción tiene su propio Durable Object con su alarma. No hay base de datos aparte, y el plan gratuito de Cloudflare sobra para uso personal.

## Privacidad

El servidor guarda la suscripción push del navegador y los textos de los avisos (nombre y dosis del medicamento, especialidad, médico y lugar de las citas), y nada más. Corre en **tu propia cuenta** de Cloudflare. El contenido de cada notificación viaja cifrado de punta a punta (RFC 8291) hasta el celular; ni Google ni Apple pueden leerlo. Al tocar "Desconectar" en la app se borra todo lo guardado para ese dispositivo.

## Desplegarlo (una sola vez, ~10 minutos)

Necesitas Node.js 18+ y una cuenta gratuita en <https://dash.cloudflare.com>.

```bash
cd push-server

# 1. Genera tus claves VAPID (guárdalas en un lugar seguro)
node generate-vapid.mjs

# 2. Inicia sesión en Cloudflare
npx wrangler login

# 3. Carga las claves como secretos (te pedirá pegar cada valor)
npx wrangler secret put VAPID_PUBLIC_KEY
npx wrangler secret put VAPID_PRIVATE_KEY
npx wrangler secret put VAPID_SUBJECT      # p. ej. mailto:tu-correo@ejemplo.com

# 4. Despliega
npx wrangler deploy
```

`wrangler deploy` imprime la URL del servidor, del estilo `https://mi-salud-push.TU-CUENTA.workers.dev`.

> Si el paso 3 se hace antes del primer deploy, wrangler puede pedir crear el Worker: acepta.

## Conectarlo en el celular

1. Abre la app (servida por **https**, por ejemplo GitHub Pages) → **Perfil** → **Recordatorios y PWA**.
2. En **Avisos con la app cerrada** pega la URL del servidor y toca **Conectar**. Acepta el permiso de notificaciones.
3. Toca **Probar en 1 min**, cierra la app y espera: debe llegar la notificación de prueba.

Para no escribir la URL en cada dispositivo, ponla en `DEFAULT_PUSH_SERVER_URL` dentro de `js/app.js`.

### Notas por plataforma

- **Android (Chrome):** funciona directo. Si los avisos llegan tarde, quita la optimización de batería para Chrome (Ajustes → Apps → Chrome → Batería → Sin restricciones).
- **iPhone (iOS 16.4+):** solo funciona con la app **instalada** en la pantalla de inicio (Compartir → "Agregar a inicio") y abierta desde ese ícono. iOS no muestra los botones de acción en la notificación.
- La app sincroniza los avisos cada vez que la abres. Si pasan más de 30 días sin abrirla, los avisos se acaban hasta la próxima vez que la abras.

## Seguridad (opcional)

Por defecto, cualquier página puede registrarse en tu servidor (solo podría mandarse notificaciones a sí misma). Para limitarlo a tu app, pon su origen en `ALLOWED_ORIGIN` dentro de `wrangler.toml` (p. ej. `https://usuario.github.io`) y vuelve a desplegar.

## Probar en local

```bash
npx wrangler dev
```

Las variables van en un archivo `.dev.vars` (ignorado por git) con `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` y `VAPID_SUBJECT`. `ALLOW_INSECURE_ENDPOINTS=true` permite endpoints `http://127.0.0.1` falsos para pruebas automáticas; nunca lo actives en producción.
