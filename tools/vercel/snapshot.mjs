#!/usr/bin/env node

/**
 * Statyczna kopia lizner.pl — to ją Vercel pokazuje odwiedzającym.
 *
 * Vercel uruchamia ten skrypt przy każdym wdrożeniu (vercel.json obok, Root
 * Directory projektu = tools/vercel). Skrypt pobiera gotowe podstrony, pliki
 * JS/CSS i zdjęcia z usługi Cloud Run i zapisuje je w ./out.
 *
 * Po co: publiczna strona nie zależy wtedy od Cloud Run, MongoDB ani limitu CPU
 * na Vercelu. Gdy źródło nie działa albo zwraca coś innego niż lizner.pl, skrypt
 * kończy się błędem, a na lizner.pl zostaje ostatnia dobra wersja.
 *
 * Z Cloud Run nadal korzystają: panel /admin, /api i podstrony dodane po
 * ostatnim wdrożeniu (rewrites w vercel.json).
 *
 * Odświeżenie treści: Vercel → Deployments → Redeploy.
 */

import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

const ZRODLO = (process.env.LIZNER_ZRODLO || 'https://lizner-564921646873.europe-west1.run.app').replace(/\/$/, '');
/** Publiczny kubełek ze zdjęciami (projekt GCP dorabiaj). */
const KUBELEK = 'https://storage.googleapis.com/lizner-media/';
const WYNIK = path.resolve('out');

/** Te podstrony muszą istnieć; pozostałe skrypt znajduje sam. */
const WYMAGANE = [
  '/',
  '/home',
  '/o-nas',
  '/oferta',
  '/oferta/doradztwo-finansowe',
  '/oferta/restrukturyzacja-finansowe',
  '/oferta/interim-management',
  '/zasady-wspopracy',
  '/zaufali-nam',
  '/kontakt',
];
const PLIKI_PUBLICZNE = ['/logo.png', '/favicon.ico'];

const czekaj = (ms) => new Promise((ok) => setTimeout(ok, ms));
const wszystkie = (tekst, wzor) => [...tekst.matchAll(wzor)].map((m) => m[1]);

async function pobierz(adres) {
  let blad;
  for (let proba = 1; proba <= 4; proba += 1) {
    try {
      const odp = await fetch(adres, { signal: AbortSignal.timeout(60_000) });
      if (odp.ok) return Buffer.from(await odp.arrayBuffer());
      blad = `HTTP ${odp.status}`;
      if (odp.status === 404 || odp.status === 403) break;
    } catch (e) {
      blad = e.message;
    }
    await czekaj(proba * 3000);
  }
  throw new Error(`${adres} → ${blad}`);
}

async function zapisz(sciezka, dane) {
  const plik = path.join(WYNIK, sciezka);
  if (!plik.startsWith(WYNIK + path.sep)) throw new Error(`Ścieżka poza katalogiem out: ${sciezka}`);
  await mkdir(path.dirname(plik), { recursive: true });
  await writeFile(plik, dane);
}

/** Pobiera listę po kilka naraz; zwraca błędy zamiast je rzucać. */
async function pobierzWszystkie(lista) {
  const bledy = [];
  const kolejka = [...lista];
  await Promise.all(
    Array.from({ length: 6 }, async () => {
      for (let poz = kolejka.shift(); poz; poz = kolejka.shift()) {
        try {
          await zapisz(poz.plik, await pobierz(poz.adres));
        } catch (e) {
          bledy.push(e.message);
        }
      }
    }),
  );
  return bledy;
}

async function main() {
  await rm(WYNIK, { recursive: true, force: true });

  const doPobrania = [...WYMAGANE];
  const widziane = new Set(doPobrania);
  const strony = [];
  const skrypty = new Set();
  const style = new Set();
  const zdjecia = new Set();

  while (doPobrania.length) {
    const adres = doPobrania.shift();
    const wymagana = WYMAGANE.includes(adres);
    const html = (await pobierz(ZRODLO + adres)).toString('utf8');
    // Treść podstrony jest w danych Next.js, w których cudzysłowy są poprzedzone „\".
    const dane = html.replaceAll('\\"', '"');

    const poprawna = dane.includes('Lizner.pl') && dane.includes('__next_f') && !dane.includes('NEXT_NOT_FOUND');
    if (!poprawna) {
      if (wymagana) throw new Error(`${ZRODLO}${adres} nie wygląda jak podstrona lizner.pl.`);
      continue;
    }

    strony.push(adres);
    await zapisz(adres === '/' ? 'index.html' : `${adres.slice(1)}.html`, html);

    wszystkie(dane, /"\d+:([^"]+?-[0-9a-f]{16})"/g).forEach((x) => skrypty.add(x));
    wszystkie(dane, /\/_next\/static\/chunks\/([^"'\s]+?)\.js/g).forEach((x) => skrypty.add(x));
    wszystkie(dane, /static\/css\/([0-9a-f]+)\.css/g).forEach((x) => style.add(x));
    wszystkie(dane, /https:\/\/storage\.googleapis\.com\/lizner-media\/([^"\\\s?/]+)/g).forEach((x) => zdjecia.add(x));

    for (const slug of wszystkie(dane, /"slug":"([a-z0-9][a-z0-9/-]*)"/g)) {
      const nowa = `/${slug}`;
      if (!widziane.has(nowa)) {
        widziane.add(nowa);
        doPobrania.push(nowa);
      }
    }
  }

  if (!skrypty.size || !style.size) throw new Error('Nie znalazłem plików JS lub CSS strony.');
  if (!zdjecia.size) throw new Error(`Nie znalazłem zdjęć z ${KUBELEK} — źródło podaje inne adresy?`);

  const bledy = await pobierzWszystkie([
    ...PLIKI_PUBLICZNE.map((x) => ({ adres: ZRODLO + x, plik: x.slice(1) })),
    ...[...skrypty].map((x) => ({ adres: `${ZRODLO}/_next/static/chunks/${x}.js`, plik: `_next/static/chunks/${x}.js` })),
    ...[...style].map((x) => ({ adres: `${ZRODLO}/_next/static/css/${x}.css`, plik: `_next/static/css/${x}.css` })),
  ]);
  if (bledy.length) throw new Error(`Brakuje plików strony:\n${bledy.join('\n')}`);

  // Pojedyncze brakujące zdjęcie nie blokuje wdrożenia, większa liczba tak.
  const bledyZdjec = await pobierzWszystkie([...zdjecia].map((x) => ({ adres: KUBELEK + x, plik: `_media/${decodeURIComponent(x)}` })));
  bledyZdjec.forEach((x) => console.warn(`! zdjęcie: ${x}`));
  if (bledyZdjec.length > 3) throw new Error(`Nie udało się pobrać zdjęć: ${bledyZdjec.length} z ${zdjecia.size}.`);

  console.log(`Podstrony (${strony.length}): ${strony.join(' ')}`);
  console.log(`JS: ${skrypty.size}, CSS: ${style.size}, zdjęcia: ${zdjecia.size - bledyZdjec.length} z ${zdjecia.size}`);
}

main().catch((e) => {
  console.error(`✗ ${e.message}`);
  process.exit(1);
});
