#!/usr/bin/env bash
# Wdrożenie usługi „lizner” w projekcie GCP dorabiaj: panel /admin, /api i
# źródło, z którego Vercel buduje statyczną kopię strony (tools/vercel).
#
# Uruchom w Google Cloud Shell, w sklonowanym repozytorium:
#   bash tools/gcp/wdroz-dorabiaj.sh
#
# Nowa wersja staje najpierw pod osobnym adresem (tag „proba”), bez ruchu.
# Ruch dostaje dopiero, gdy panel działa, a wszystkie zdjęcia ze strony
# „Zaufali nam” ładują się z kubełka. Inaczej zostaje poprzednia wersja.
#
# Bazę i sekrety bierze z działającej usługi i niczego z nich nie wypisuje.

set -euo pipefail

PROJEKT="${PROJEKT:-dorabiaj}"
REGION="${REGION:-europe-west1}"
SERWIS="${SERWIS:-lizner}"
KUBELEK="${KUBELEK:-lizner-media}"
ADRES_ZDJEC="https://storage.googleapis.com/$KUBELEK/"

info() { printf '\n\033[1;36m▶ %s\033[0m\n' "$*"; }
ok()   { printf '  \033[32m✓\033[0m %s\n' "$*"; }
stop() { printf '\n\033[31m✗ %s\033[0m\n' "$*"; exit 1; }

cd "$(dirname "$0")/../.."
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
run() { gcloud run "$@" --project="$PROJEKT" --region="$REGION" --quiet; }

info "Zmienne z działającej usługi"
run services describe "$SERWIS" --format=json > "$TMP/usluga.json"
zmienna() { jq -r --arg k "$1" '.spec.template.spec.containers[0].env[]? | select(.name==$k) | .value // empty' "$TMP/usluga.json"; }
zmienna MONGODB_URI > "$TMP/mongodb_uri"
zmienna PAYLOAD_SECRET > "$TMP/payload_secret"
[ -s "$TMP/mongodb_uri" ] && [ -s "$TMP/payload_secret" ] || stop "Usługa $SERWIS nie ma MONGODB_URI albo PAYLOAD_SECRET."
ARGI=(--build-arg "NEXT_PUBLIC_GCS_BUCKET=$KUBELEK")
for k in NEXT_PUBLIC_APP_URL NEXT_PUBLIC_SERVER_URL PAYLOAD_PUBLIC_SERVER_URL PAYLOAD_CONFIG_PATH; do
  ARGI+=(--build-arg "$k=$(zmienna "$k")")
done
ok "gotowe"

info "Obraz"
REJESTR="$REGION-docker.pkg.dev"
OBRAZ="$REJESTR/$PROJEKT/web/$SERWIS:$(git rev-parse --short=12 HEAD)"
if gcloud artifacts docker images describe "$OBRAZ" --project="$PROJEKT" >/dev/null 2>&1; then
  ok "ta wersja już jest w rejestrze — bez ponownego budowania"
else
  gcloud auth configure-docker "$REJESTR" --quiet 2>/dev/null
  DOCKER_BUILDKIT=1 docker build \
    --secret id=mongodb_uri,src="$TMP/mongodb_uri" \
    --secret id=payload_secret,src="$TMP/payload_secret" \
    "${ARGI[@]}" -t "$OBRAZ" .
  # Sieć w Cloud Shell potrafi zerwać połączenie w trakcie wysyłania.
  for proba in 1 2 3 4; do
    docker push --quiet "$OBRAZ" && break
    [ "$proba" -lt 4 ] || stop "Nie udało się wysłać obrazu — uruchom skrypt jeszcze raz."
    sleep 5
  done
fi
ok "$OBRAZ"

info "Wersja próbna (bez ruchu)"
run deploy "$SERWIS" --image="$OBRAZ" --no-traffic --tag=proba \
  --update-env-vars="NEXT_PUBLIC_GCS_BUCKET=$KUBELEK" \
  --remove-env-vars=NEXT_PUBLIC_S3_ENDPOINT,NEXT_PUBLIC_S3_BUCKET
PROBA=$(run services describe "$SERWIS" --format=json | jq -r '.status.traffic[] | select(.tag=="proba") | .url')
ok "$PROBA"

info "Sprawdzenie"
pobierz() { curl -s --max-time 90 --retry 4 --retry-all-errors "$@" || true; }
kod() { pobierz -o /dev/null -w '%{http_code}' "$1"; }
[ "$(kod "$PROBA/admin")" = 200 ] || stop "Panel /admin nie odpowiada pod $PROBA — ruch zostaje na poprzedniej wersji."
pobierz "$PROBA/zaufali-nam" > "$TMP/zaufali.html"
! grep -q 'amazonaws\.com' "$TMP/zaufali.html" || stop "Strona nadal podaje adresy AWS — ruch zostaje na poprzedniej wersji."
grep -oE "${ADRES_ZDJEC//./\\.}[^\"\\\\ ?&]+" "$TMP/zaufali.html" | sort -u > "$TMP/zdjecia" || true
ILE=$(wc -l < "$TMP/zdjecia")
[ "$ILE" -gt 0 ] || stop "Strona „Zaufali nam” nie podaje żadnych zdjęć z $ADRES_ZDJEC — ruch zostaje na poprzedniej wersji."
while read -r z; do
  [ "$(kod "$z")" = 200 ] || stop "Brak zdjęcia $z — ruch zostaje na poprzedniej wersji."
  [ "$(kod "$PROBA/_next/image?w=640&q=75&url=$z")" = 200 ] || stop "Strona nie potrafi pokazać $z — ruch zostaje na poprzedniej wersji."
done < "$TMP/zdjecia"
ok "panel działa, zdjęć: $ILE, wszystkie się ładują"

info "Przełączenie ruchu"
run services update-traffic "$SERWIS" --to-latest --remove-tags=proba >/dev/null
ok "gotowe — teraz Vercel → Deployments → Redeploy odświeży statyczną kopię"
