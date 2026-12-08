/**
 * PayPal → Discord Webhook Bridge (Cloudflare Worker)
 * ---------------------------------------------------------------
 * Riceve gli eventi webhook di PayPal su POST /paypal-webhook,
 * ne verifica l'autenticità tramite l'API ufficiale di PayPal
 * e, per gli eventi PAYMENT.CAPTURE.COMPLETED, invia un Embed
 * formattato al webhook Discord configurato.
 *
 * Configurazione (vedi README):
 *   - Secret:  DISCORD_WEBHOOK_URL, PAYPAL_CLIENT_ID,
 *              PAYPAL_CLIENT_SECRET, PAYPAL_WEBHOOK_ID
 *   - Vars:    PAYPAL_MODE ("sandbox" | "live"),
 *              SKIP_SIGNATURE_VERIFICATION ("true" | "false")
 *   - KV (facoltativo): EVENTI_GESTITI, per bloccare i doppioni
 */

// ---------------------------------------------------------------
// Cache del token PayPal
// ---------------------------------------------------------------
// Le variabili a livello di modulo sopravvivono tra una richiesta e
// l'altra finché l'istanza del Worker resta "calda": così evito di
// chiedere un nuovo token a ogni webhook. Se l'istanza viene
// riciclata, il token viene semplicemente richiesto di nuovo.
let tokenInCache = null; // { valore, scadenza, chiave }

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // Endpoint di controllo: aprilo nel browser per vedere se il Worker è attivo
    if (request.method === 'GET' && url.pathname === '/') {
      return new Response(
        `PayPal → Discord bridge attivo (modalità: ${env.PAYPAL_MODE || 'sandbox'})`
      );
    }

    if (url.pathname !== '/paypal-webhook') {
      return new Response('Non trovato', { status: 404 });
    }
    if (request.method !== 'POST') {
      return new Response('Metodo non consentito', { status: 405 });
    }

    // Controllo la configurazione prima di fare qualsiasi cosa
    const erroreConfig = controllaConfigurazione(env);
    if (erroreConfig) {
      console.error(erroreConfig);
      return new Response('Configurazione incompleta', { status: 500 });
    }

    return gestisciWebhook(request, env);
  },
};

// ---------------------------------------------------------------
// 1. Configurazione
// ---------------------------------------------------------------
function controllaConfigurazione(env) {
  const obbligatorie = [
    'DISCORD_WEBHOOK_URL',
    'PAYPAL_CLIENT_ID',
    'PAYPAL_CLIENT_SECRET',
    'PAYPAL_WEBHOOK_ID',
  ];
  const mancanti = obbligatorie.filter((nome) => !env[nome]);
  if (mancanti.length > 0) {
    return `❌ Secret mancanti: ${mancanti.join(', ')}`;
  }
  const modalita = env.PAYPAL_MODE || 'sandbox';
  if (!['sandbox', 'live'].includes(modalita)) {
    return '❌ PAYPAL_MODE deve essere "sandbox" oppure "live".';
  }
  return null;
}

function modalitaPayPal(env) {
  return env.PAYPAL_MODE === 'live' ? 'live' : 'sandbox';
}

function baseApiPayPal(env) {
  return modalitaPayPal(env) === 'live'
    ? 'https://api-m.paypal.com'
    : 'https://api-m.sandbox.paypal.com';
}

// Il salto della verifica è permesso SOLO in sandbox, mai in produzione
function saltaVerifica(env) {
  return (
    modalitaPayPal(env) === 'sandbox' &&
    env.SKIP_SIGNATURE_VERIFICATION === 'true'
  );
}

// ---------------------------------------------------------------
// 2. Gestione del webhook
// ---------------------------------------------------------------
async function gestisciWebhook(request, env) {
  // Leggo il corpo come testo: mi serve l'originale per la verifica
  const rawBody = await request.text();

  let evento;
  try {
    evento = JSON.parse(rawBody);
  } catch {
    return new Response('JSON non valido', { status: 400 });
  }

  console.log(`📩 Evento ricevuto: ${evento.event_type} (id: ${evento.id})`);

  const verificaSaltata = saltaVerifica(env);

  // --- Verifica autenticità ---
  if (verificaSaltata) {
    console.warn('⚠️ Verifica della firma DISATTIVATA (solo per test col simulatore).');
  } else {
    try {
      const valido = await verificaFirmaPayPal(request.headers, rawBody, env);
      if (!valido) {
        console.warn('⛔ Firma non valida: richiesta scartata.');
        return new Response('Firma non valida', { status: 400 });
      }
    } catch (err) {
      console.error(`Errore durante la verifica: ${err.message}`);
      // 500 → PayPal riproverà più tardi
      return new Response('Errore di verifica', { status: 500 });
    }
  }

  // --- Eventi non gestiti: rispondo 200 e basta ---
  if (evento.event_type !== 'PAYMENT.CAPTURE.COMPLETED') {
    return new Response('Evento ignorato', { status: 200 });
  }

  // --- Duplicati (solo se hai collegato il KV EVENTI_GESTITI) ---
  if (env.EVENTI_GESTITI && evento.id) {
    const giaVisto = await env.EVENTI_GESTITI.get(evento.id);
    if (giaVisto) {
      console.log('↩️ Evento già notificato, ignoro il duplicato.');
      return new Response('Duplicato', { status: 200 });
    }
  }

  // --- Estrazione dati e invio su Discord ---
  try {
    const risorsa = evento.resource || {};
    const { nome, email } = await recuperaAcquirente(risorsa, env);

    await inviaNotificaDiscord(env, {
      importo: risorsa.amount?.value ?? '?',
      valuta: risorsa.amount?.currency_code ?? '',
      idTransazione: risorsa.id ?? 'N/D',
      nome,
      email,
      data: risorsa.create_time || evento.create_time,
      simulato: verificaSaltata,
    });

    // Ricordo l'evento per 7 giorni (PayPal ritenta al massimo per 3 giorni)
    if (env.EVENTI_GESTITI && evento.id) {
      await env.EVENTI_GESTITI.put(evento.id, '1', {
        expirationTtl: 60 * 60 * 24 * 7,
      });
    }

    console.log(`✅ Notifica inviata su Discord per la transazione ${risorsa.id}`);
    return new Response('OK', { status: 200 });
  } catch (err) {
    console.error(`Errore nell'invio a Discord: ${err.message}`);
    // 500 → PayPal ritenterà l'invio dell'evento
    return new Response('Errore invio Discord', { status: 500 });
  }
}

// ---------------------------------------------------------------
// 3. Token di accesso PayPal (OAuth2 client_credentials)
// ---------------------------------------------------------------
async function ottieniAccessToken(env) {
  // La chiave distingue sandbox e live, nel caso cambi modalità
  const chiave = `${modalitaPayPal(env)}:${env.PAYPAL_CLIENT_ID}`;

  // Riutilizzo il token finché mancano più di 60 secondi alla scadenza
  if (
    tokenInCache &&
    tokenInCache.chiave === chiave &&
    Date.now() < tokenInCache.scadenza - 60_000
  ) {
    return tokenInCache.valore;
  }

  const credenziali = btoa(`${env.PAYPAL_CLIENT_ID}:${env.PAYPAL_CLIENT_SECRET}`);

  const risposta = await fetch(`${baseApiPayPal(env)}/v1/oauth2/token`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${credenziali}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
  });

  if (!risposta.ok) {
    const testo = await risposta.text();
    throw new Error(`Impossibile ottenere il token PayPal (${risposta.status}): ${testo}`);
  }

  const dati = await risposta.json();
  tokenInCache = {
    valore: dati.access_token,
    scadenza: Date.now() + dati.expires_in * 1000,
    chiave,
  };
  return tokenInCache.valore;
}

// ---------------------------------------------------------------
// 4. Verifica della firma del webhook
// ---------------------------------------------------------------
/**
 * Chiama /v1/notifications/verify-webhook-signature.
 *
 * NOTA IMPORTANTE: passo a PayPal il corpo ORIGINALE ricevuto (rawBody),
 * non l'oggetto JSON ri-serializzato. Ri-serializzare con JSON.stringify
 * può cambiare l'ordine/formato dei campi e far fallire la verifica.
 */
async function verificaFirmaPayPal(headers, rawBody, env) {
  const intestazioni = {
    auth_algo: headers.get('paypal-auth-algo'),
    cert_url: headers.get('paypal-cert-url'),
    transmission_id: headers.get('paypal-transmission-id'),
    transmission_sig: headers.get('paypal-transmission-sig'),
    transmission_time: headers.get('paypal-transmission-time'),
  };

  // Se manca anche solo un header, la richiesta non arriva da PayPal
  if (Object.values(intestazioni).some((v) => !v)) {
    console.warn('Header PayPal mancanti nella richiesta.');
    return false;
  }

  const token = await ottieniAccessToken(env);

  // Costruisco il JSON a mano per inserire il webhook_event "così com'è"
  const corpoVerifica =
    '{' +
    `"auth_algo":${JSON.stringify(intestazioni.auth_algo)},` +
    `"cert_url":${JSON.stringify(intestazioni.cert_url)},` +
    `"transmission_id":${JSON.stringify(intestazioni.transmission_id)},` +
    `"transmission_sig":${JSON.stringify(intestazioni.transmission_sig)},` +
    `"transmission_time":${JSON.stringify(intestazioni.transmission_time)},` +
    `"webhook_id":${JSON.stringify(env.PAYPAL_WEBHOOK_ID)},` +
    `"webhook_event":${rawBody}` +
    '}';

  const risposta = await fetch(
    `${baseApiPayPal(env)}/v1/notifications/verify-webhook-signature`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: corpoVerifica,
    }
  );

  if (!risposta.ok) {
    const testo = await risposta.text();
    console.error(`Errore nella chiamata di verifica (${risposta.status}): ${testo}`);
    return false;
  }

  const esito = await risposta.json();
  return esito.verification_status === 'SUCCESS';
}

// ---------------------------------------------------------------
// 5. Recupero (facoltativo) dei dati dell'acquirente
// ---------------------------------------------------------------
/**
 * L'evento PAYMENT.CAPTURE.COMPLETED spesso NON contiene nome/email
 * dell'acquirente: questi dati stanno nell'ordine collegato.
 * Se nel payload c'è l'ID ordine, provo a leggerlo da
 * /v2/checkout/orders/{id}. Se fallisce, proseguo senza bloccare.
 */
async function recuperaAcquirente(risorsa, env) {
  // Alcuni payload includono già il payer
  if (risorsa.payer) {
    return estraiDatiPayer(risorsa.payer);
  }

  const orderId = risorsa?.supplementary_data?.related_ids?.order_id;
  if (!orderId) return { nome: null, email: null };

  try {
    const token = await ottieniAccessToken(env);
    const risposta = await fetch(
      `${baseApiPayPal(env)}/v2/checkout/orders/${encodeURIComponent(orderId)}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!risposta.ok) return { nome: null, email: null };

    const ordine = await risposta.json();
    return estraiDatiPayer(ordine.payer || ordine.payment_source?.paypal);
  } catch (err) {
    console.warn(`Impossibile recuperare l'ordine ${orderId}: ${err.message}`);
    return { nome: null, email: null };
  }
}

function estraiDatiPayer(payer) {
  if (!payer) return { nome: null, email: null };
  const nomeCompleto = [payer.name?.given_name, payer.name?.surname]
    .filter(Boolean)
    .join(' ');
  return {
    nome: nomeCompleto || null,
    email: payer.email_address || null,
  };
}

// ---------------------------------------------------------------
// 6. Invio dell'Embed a Discord
// ---------------------------------------------------------------
async function inviaNotificaDiscord(env, { importo, valuta, idTransazione, nome, email, data, simulato }) {
  const embed = {
    title: '💰 Pagamento PayPal completato',
    color: 0x2ecc71, // verde
    fields: [
      { name: 'Importo', value: `**${importo} ${valuta}**`, inline: true },
      { name: 'ID transazione', value: `\`${idTransazione}\``, inline: true },
      { name: 'Acquirente', value: nome || 'Non disponibile', inline: false },
      { name: 'Email', value: email || 'Non disponibile', inline: false },
    ],
    footer: {
      text: `PayPal ${modalitaPayPal(env).toUpperCase()}${simulato ? ' • evento NON verificato (test)' : ''}`,
    },
    timestamp: data || new Date().toISOString(),
  };

  const risposta = await fetch(env.DISCORD_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'PayPal',
      embeds: [embed],
    }),
  });

  // Discord risponde 204 No Content quando va tutto bene
  if (!risposta.ok) {
    const testo = await risposta.text();
    throw new Error(`Discord ha risposto ${risposta.status}: ${testo}`);
  }
}
