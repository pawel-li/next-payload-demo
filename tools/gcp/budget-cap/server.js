/**
 * Twardy limit kosztów projektu GCP (docs/gcp.md).
 *
 * Google Cloud nie ma wbudowanego limitu wydatków — budżet tylko powiadamia.
 * Ta usługa dostaje powiadomienia budżetu (Pub/Sub push) i gdy rzeczywisty
 * koszt w okresie dojdzie do kwoty budżetu, odłącza projekt od konta
 * rozliczeniowego. Wszystko w projekcie staje — łącznie ze stroną — dopóki
 * właściciel nie podepnie płatności z powrotem. Tak opisuje to Google:
 * https://cloud.google.com/billing/docs/how-to/disable-billing-with-notifications
 *
 * Bez zależności: token konta serwisowego z serwera metadanych, Cloud Billing
 * przez fetch. Odpowiedź 2xx = komunikat obsłużony; błąd API zwraca 500, żeby
 * Pub/Sub spróbował ponownie.
 */

const http = require('http');

const METADATA = process.env.METADATA_URL || 'http://metadata.google.internal/computeMetadata/v1';
const BILLING = process.env.BILLING_API_URL || 'https://cloudbilling.googleapis.com/v1';

async function metadane(sciezka) {
  const odp = await fetch(`${METADATA}${sciezka}`, { headers: { 'Metadata-Flavor': 'Google' } });
  if (!odp.ok) throw new Error(`metadata ${sciezka}: HTTP ${odp.status}`);
  return odp.text();
}

async function token() {
  return JSON.parse(await metadane('/instance/service-accounts/default/token')).access_token;
}

async function projekt() {
  return process.env.GCP_PROJECT_ID || (await metadane('/project/project-id'));
}

/** Zwraca opis tego, co zrobiono — trafia do logu. */
async function obsluz(powiadomienie) {
  const koszt = Number(powiadomienie.costAmount);
  const budzet = Number(powiadomienie.budgetAmount);
  const waluta = powiadomienie.currencyCode || '';

  if (!Number.isFinite(koszt) || !Number.isFinite(budzet) || budzet <= 0) {
    return `pominięte: brak kwot w powiadomieniu (${JSON.stringify(powiadomienie).slice(0, 200)})`;
  }
  if (koszt < budzet) {
    return `w limicie: ${koszt.toFixed(2)} z ${budzet.toFixed(2)} ${waluta}`;
  }

  const id = await projekt();
  const naglowki = { authorization: `Bearer ${await token()}`, 'content-type': 'application/json' };
  const adres = `${BILLING}/projects/${encodeURIComponent(id)}/billingInfo`;

  const stan = await fetch(adres, { headers: naglowki });
  if (!stan.ok) throw new Error(`getBillingInfo: HTTP ${stan.status} ${await stan.text()}`);
  if (!(await stan.json()).billingEnabled) {
    return `limit przekroczony (${koszt.toFixed(2)} ${waluta}), płatności już były odłączone`;
  }

  const odp = await fetch(adres, { method: 'PUT', headers: naglowki, body: JSON.stringify({ billingAccountName: '' }) });
  if (!odp.ok) throw new Error(`updateBillingInfo: HTTP ${odp.status} ${await odp.text()}`);
  return `LIMIT PRZEKROCZONY: ${koszt.toFixed(2)} z ${budzet.toFixed(2)} ${waluta} — odłączono płatności projektu ${id}`;
}

const serwer = http.createServer((req, res) => {
  if (req.method !== 'POST') {
    res.writeHead(200).end('budget-cap');
    return;
  }
  let cialo = '';
  req.on('data', (c) => (cialo += c));
  req.on('end', async () => {
    try {
      const koperta = JSON.parse(cialo || '{}');
      const dane = koperta.message?.data ? Buffer.from(koperta.message.data, 'base64').toString('utf8') : '{}';
      const wynik = await obsluz(JSON.parse(dane));
      console.log(wynik);
      res.writeHead(204).end();
    } catch (err) {
      console.error('Błąd obsługi powiadomienia budżetu:', err instanceof Error ? err.message : err);
      res.writeHead(500).end();
    }
  });
});

serwer.listen(Number(process.env.PORT) || 8080, () => console.log('budget-cap gotowy'));
