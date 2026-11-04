#!/usr/bin/env node
/**
 * Kopia zdjęć lizner.pl z AWS S3 do Google Cloud Storage.
 *
 *   MONGODB_URI=… GCS_BUCKET=… node kopiuj-media.mjs
 *
 * Lista plików pochodzi z kolekcji `media` w MongoDB (Payload trzyma tam nazwę
 * pliku i nazwy wersji rozmiarów). Pliki są publiczne w kubełku
 * `leszek-payload`, więc pobranie nie wymaga kluczy AWS. Wgranie: `gcloud
 * storage cp` (uwierzytelnienie z workflow). Plik, który już jest w GCS z tym
 * samym rozmiarem, jest pomijany — skrypt można puszczać wielokrotnie.
 */

import { MongoClient } from 'mongodb';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { MONGODB_URI, GCS_BUCKET } = process.env;
if (!MONGODB_URI || !GCS_BUCKET) {
  console.log('::error::Brak MONGODB_URI albo GCS_BUCKET.');
  process.exit(1);
}

const ZRODLA = [
  (f) => `https://s3.eu-central-1.amazonaws.com/leszek-payload/${encodeURIComponent(f)}`,
  (f) => `https://leszek-payload.s3.eu-central-1.amazonaws.com/${encodeURIComponent(f)}`,
];

function rozmiarWGcs(plik) {
  try {
    const out = execFileSync('gcloud', ['storage', 'objects', 'describe', `gs://${GCS_BUCKET}/${plik}`, '--format=value(size)'], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return Number(String(out).trim());
  } catch {
    return -1;
  }
}

async function pobierz(plik) {
  for (const adres of ZRODLA) {
    const odp = await fetch(adres(plik));
    if (odp.ok) return { dane: Buffer.from(await odp.arrayBuffer()), typ: odp.headers.get('content-type') || '' };
  }
  return null;
}

const klient = new MongoClient(MONGODB_URI);
await klient.connect();
const dokumenty = await klient.db().collection('media').find({}, { projection: { filename: 1, sizes: 1, mimeType: 1 } }).toArray();
await klient.close();

const pliki = new Map();
for (const d of dokumenty) {
  if (d.filename) pliki.set(d.filename, d.mimeType || '');
  for (const rozmiar of Object.values(d.sizes || {})) {
    if (rozmiar?.filename) pliki.set(rozmiar.filename, d.mimeType || '');
  }
}
console.log(`Dokumentów media: ${dokumenty.length}, plików do skopiowania: ${pliki.size}`);

const katalog = mkdtempSync(join(tmpdir(), 'media-'));
let skopiowane = 0;
let pominiete = 0;
const bledy = [];

for (const [plik, mime] of pliki) {
  const plikPobrany = await pobierz(plik);
  if (!plikPobrany) {
    bledy.push(plik);
    console.log(`✗ ${plik} — nie ma go pod żadnym adresem S3`);
    continue;
  }
  if (rozmiarWGcs(plik) === plikPobrany.dane.length) {
    pominiete++;
    continue;
  }
  const lokalny = join(katalog, 'plik');
  writeFileSync(lokalny, plikPobrany.dane);
  const typ = mime || plikPobrany.typ || 'application/octet-stream';
  execFileSync('gcloud', ['storage', 'cp', lokalny, `gs://${GCS_BUCKET}/${plik}`, `--content-type=${typ}`, '--cache-control=public, max-age=31536000'], {
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  skopiowane++;
  console.log(`✓ ${plik} (${Math.round(plikPobrany.dane.length / 1024)} KB)`);
}
rmSync(katalog, { recursive: true, force: true });

console.log(`\nSkopiowano: ${skopiowane}, już były: ${pominiete}, błędy: ${bledy.length}`);
if (process.env.GITHUB_STEP_SUMMARY) {
  writeFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    `### Zdjęcia lizner.pl → gs://${GCS_BUCKET}\n\nPlików: ${pliki.size}, skopiowano: ${skopiowane}, już były: ${pominiete}, błędy: ${bledy.length}\n` +
      (bledy.length ? `\nBrakujące w S3: ${bledy.map((b) => `\`${b}\``).join(', ')}\n` : ''),
    { flag: 'a' }
  );
}
if (bledy.length && skopiowane + pominiete === 0) process.exit(1);
