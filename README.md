# PayPal → Discord (Cloudflare Worker)

Worker che riceve i webhook PayPal, ne verifica la firma e invia un Embed su Discord per ogni `PAYMENT.CAPTURE.COMPLETED`. Gira su Cloudflare: niente server da tenere acceso, niente ngrok.

## 1. Installazione

```bash
cd paypal-discord-worker
npm install
npx wrangler login
```

## 2. Primo deploy

```bash
npm run deploy
```

Wrangler ti restituisce l'URL del Worker, ad esempio:
`https://paypal-discord-webhook.TUO-ACCOUNT.workers.dev`

L'endpoint per PayPal sarà quindi:
`https://paypal-discord-webhook.TUO-ACCOUNT.workers.dev/paypal-webhook`

## 3. Webhook Discord

1. Discord → **Impostazioni canale → Integrazioni → Webhook → Nuovo webhook**.
2. Scegli il canale e **Copia URL webhook**.

## 4. Webhook PayPal

1. developer.paypal.com → **Apps & Credentials** (Sandbox) → apri la tua app.
2. Copia **Client ID** e **Secret**.
3. Sezione **Webhooks → Add Webhook**:
   - URL: `https://paypal-discord-webhook.TUO-ACCOUNT.workers.dev/paypal-webhook`
   - Evento: **Payment capture completed**
4. Salva e copia il **Webhook ID**.

## 5. Imposta i secret

Ogni comando ti chiede di incollare il valore:

```bash
npx wrangler secret put DISCORD_WEBHOOK_URL
npx wrangler secret put PAYPAL_CLIENT_ID
npx wrangler secret put PAYPAL_CLIENT_SECRET
npx wrangler secret put PAYPAL_WEBHOOK_ID
```

I secret sono attivi subito, non serve un nuovo deploy. Apri l'URL del Worker nel browser: deve comparire "PayPal → Discord bridge attivo".

## 6. (Facoltativo) Blocco dei doppioni con KV

PayPal a volte reinvia lo stesso evento. Per evitare notifiche doppie:

```bash
npx wrangler kv namespace create EVENTI_GESTITI
```

Togli i `#` dal blocco `[[kv_namespaces]]` in `wrangler.toml`, incolla l'id e rifai `npm run deploy`. Senza KV il Worker funziona lo stesso, solo senza controllo dei doppioni.

## 7. Test

Tieni aperti i log in un terminale:

```bash
npm run logs
```

### A) Webhooks Simulator (rapido)

PayPal **non permette di verificare la firma degli eventi del simulatore**, quindi:

1. In `wrangler.toml` metti `SKIP_SIGNATURE_VERIFICATION = "true"` e fai `npm run deploy`.
2. developer.paypal.com → **Testing Tools → Webhooks Simulator**.
3. URL del Worker + `/paypal-webhook`, evento **Payment capture completed** → **Send Test**.
4. Su Discord arriva l'Embed con la nota "evento NON verificato". Nome ed email risultano "Non disponibile" perché l'ordine simulato non esiste.
5. **Rimetti `SKIP_SIGNATURE_VERIFICATION = "false"`** e rifai il deploy.

### B) Pagamento sandbox reale (verifica completa)

1. **Testing Tools → Sandbox Accounts**: usa l'account Personal di prova per pagare il tuo account Business di prova.
2. Alla cattura del pagamento PayPal invia il webhook firmato: il Worker lo verifica e su Discord arrivano anche nome ed email.

Dalla dashboard PayPal (**Webhooks → Webhook events**) puoi vedere gli invii e reinviarli con **Resend**.

## 8. Test in locale (facoltativo)

```bash
cp .dev.vars.example .dev.vars   # compila i valori
npm run dev
```

Il Worker gira su `http://localhost:8787`. Per farlo raggiungere da PayPal serve comunque un tunnel (ngrok o `cloudflared tunnel`), quindi di solito è più comodo testare direttamente col deploy.

## 9. Passaggio in produzione

1. Crea app e webhook nella sezione **Live** di PayPal.
2. Aggiorna i secret con le credenziali Live e il nuovo Webhook ID.
3. In `wrangler.toml` metti `PAYPAL_MODE = "live"` e fai `npm run deploy`. In live la verifica della firma è sempre attiva, anche se `SKIP_SIGNATURE_VERIFICATION` è `"true"`.

## Codici di risposta

| Situazione | Risposta | PayPal riprova? |
|---|---|---|
| Notifica inviata | 200 | No |
| Evento diverso da CAPTURE.COMPLETED | 200 | No |
| Evento duplicato (con KV) | 200 | No |
| Firma non valida | 400 | No |
| Errore PayPal API o Discord | 500 | Sì |
