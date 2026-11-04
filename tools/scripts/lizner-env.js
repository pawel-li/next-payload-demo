#!/usr/bin/env node

/**
 * Zmienne lizner.pl dla wdrożenia na Cloud Run (.github/workflows/gcp-deploy.yml).
 *
 *   node tools/scripts/lizner-env.js <usluga.json>
 *
 * W projekcie „lizner” zmienne trafiają do usługi już przy konfiguracji
 * (tools/gcp/bootstrap.sh kopiuje je z dawnej usługi w projekcie dorabiaj),
 * więc zwykle źródłem jest sama usługa. Vercel zostaje jako zapas, gdyby
 * repozytorium miało sekret VERCEL_TOKEN.
 *
 * Źródło wartości:
 * - jeśli usługa `lizner` na Cloud Run już ma MONGODB_URI (plik z
 *   `gcloud run services describe --format=json`) — biorę stamtąd; Vercel nie
 *   jest wtedy potrzebny,
 * - inaczej (pierwsze wdrożenie) — z projektu `next-payload-demo` na Vercelu,
 *   odszyfrowane przez API (zmienne są typu "encrypted", da się je odczytać).
 *
 * Wynik w $RUNNER_TEMP/lizner/:
 * - mongodb_uri, payload_secret — pliki dla sekretów BuildKit (`docker build --secret`),
 * - build-args — NEXT_PUBLIC_* i PAYLOAD_PUBLIC_* dla `docker build`,
 * - run-env.txt — lista dla `gcloud run deploy --update-env-vars` (separator `|`).
 *
 * Każda wartość jest maskowana w logu, zanim cokolwiek zostanie wypisane.
 */

const fs = require('fs');
const path = require('path');

const PROJEKT_VERCEL = 'next-payload-demo';
/** Cloud Run sam ustawia PORT; wartość z Vercela by mu przeszkadzała. */
const POMIJANE = new Set(['PORT']);
const DO_BUILDA = [
  'NEXT_PUBLIC_APP_URL',
  'NEXT_PUBLIC_SERVER_URL',
  'NEXT_PUBLIC_S3_ENDPOINT',
  'NEXT_PUBLIC_S3_BUCKET',
  'PAYLOAD_PUBLIC_SERVER_URL',
  'PAYLOAD_CONFIG_PATH',
];

function blad(komunikat) {
  console.log(`::error::${komunikat}`);
  process.exit(1);
}

function maskuj(wartosc) {
  for (const linia of String(wartosc).split(/\r?\n/)) {
    if (linia.trim().length >= 6) console.log(`::add-mask::${linia.trim()}`);
  }
}

function zUslugi(plik) {
  if (!plik || !fs.existsSync(plik)) return null;
  let opis;
  try {
    opis = JSON.parse(fs.readFileSync(plik, 'utf8'));
  } catch {
    return null;
  }
  const env = opis?.spec?.template?.spec?.containers?.[0]?.env || [];
  const zmienne = Object.fromEntries(env.filter((e) => typeof e.value === 'string').map((e) => [e.name, e.value]));
  return zmienne.MONGODB_URI ? zmienne : null;
}

async function zVercela() {
  const token = process.env.VERCEL_TOKEN;
  if (!token) blad('Brak VERCEL_TOKEN — a usługa lizner nie ma jeszcze zmiennych, więc nie ma ich skąd wziąć.');
  const api = process.env.VERCEL_API_URL || 'https://api.vercel.com';
  const naglowki = { authorization: `Bearer ${token}` };

  const lista = await fetch(`${api}/v9/projects/${PROJEKT_VERCEL}/env`, { headers: naglowki });
  if (!lista.ok) blad(`Vercel nie oddał listy zmiennych projektu ${PROJEKT_VERCEL} (HTTP ${lista.status}).`);
  const { envs = [] } = await lista.json();

  const zmienne = {};
  for (const e of envs) {
    if (!(e.target || []).includes('production')) continue;
    // Pojedynczo, z decrypt=true — lista nie zawsze oddaje odszyfrowane wartości.
    const odp = await fetch(`${api}/v1/projects/${PROJEKT_VERCEL}/env/${e.id}?decrypt=true`, { headers: naglowki });
    if (!odp.ok) blad(`Nie udało się odczytać zmiennej ${e.key} (HTTP ${odp.status}).`);
    const { value } = await odp.json();
    if (typeof value === 'string' && value !== '') zmienne[e.key] = value;
  }
  return zmienne;
}

async function main() {
  const { RUNNER_TEMP, GITHUB_OUTPUT } = process.env;
  if (!RUNNER_TEMP) blad('Skrypt działa tylko w GitHub Actions (brak RUNNER_TEMP).');

  let zrodlo = 'Cloud Run';
  let zmienne = zUslugi(process.argv[2]);
  if (!zmienne) {
    zrodlo = 'Vercel';
    zmienne = await zVercela();
  }
  // Publiczne z definicji (trafiają do przeglądarki) — maska tylko zaciemniłaby log.
  for (const [klucz, wartosc] of Object.entries(zmienne)) {
    if (!/^(NEXT_PUBLIC_|PAYLOAD_PUBLIC_)/.test(klucz)) maskuj(wartosc);
  }
  for (const klucz of POMIJANE) delete zmienne[klucz];

  if (!zmienne.MONGODB_URI) blad(`Brak MONGODB_URI (źródło: ${zrodlo}).`);
  if (!zmienne.PAYLOAD_SECRET) blad(`Brak PAYLOAD_SECRET (źródło: ${zrodlo}).`);

  const katalog = path.join(RUNNER_TEMP, 'lizner');
  fs.mkdirSync(katalog, { recursive: true });
  fs.writeFileSync(path.join(katalog, 'mongodb_uri'), zmienne.MONGODB_URI);
  fs.writeFileSync(path.join(katalog, 'payload_secret'), zmienne.PAYLOAD_SECRET);
  fs.writeFileSync(
    path.join(katalog, 'build-args'),
    DO_BUILDA.filter((k) => zmienne[k]).map((k) => `${k}=${zmienne[k]}`).join('\n') + '\n'
  );

  for (const [klucz, wartosc] of Object.entries(zmienne)) {
    if (wartosc.includes('|')) blad(`Wartość ${klucz} zawiera „|" — zmień separator w lizner-env.js.`);
  }
  fs.writeFileSync(
    path.join(katalog, 'run-env.txt'),
    '^|^' + Object.entries(zmienne).map(([k, v]) => `${k}=${v}`).join('|')
  );

  console.log(`Źródło zmiennych: ${zrodlo}. Klucze: ${Object.keys(zmienne).sort().join(', ')}`);
  if (GITHUB_OUTPUT) fs.appendFileSync(GITHUB_OUTPUT, `zrodlo=${zrodlo}\n`);
}

main().catch((e) => blad(e instanceof Error ? e.message : String(e)));
