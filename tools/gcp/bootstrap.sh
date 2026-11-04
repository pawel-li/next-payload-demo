#!/usr/bin/env bash
# lizner.pl na Google Cloud Run — jednorazowa konfiguracja projektu GCP „lizner”.
#
# Uruchom w Google Cloud Shell (https://shell.cloud.google.com):
#   bash <(curl -fsSL https://raw.githubusercontent.com/pawel-li/next-payload-demo/main/tools/gcp/bootstrap.sh)
# Można puścić ponownie: to, co już istnieje, zostaje bez zmian.
#
# Co robi:
#  1. zakłada projekt „lizner” i podpina go do konta rozliczeniowego,
#  2. włącza API, repozytorium obrazów i dwa kubełki: zdjęcia (publiczny) i
#     kopie zapasowe bazy (prywatny),
#  3. konta serwisowe i dostęp bez kluczy dla GitHub Actions tego repozytorium
#     (tylko gałąź main),
#  4. budżet 10 zł/mies.; po przekroczeniu usługa budget-cap odłącza płatności,
#  5. usługę „lizner” ze zmiennymi (MongoDB, Payload, S3) skopiowanymi z
#     dotychczasowej usługi w projekcie dorabiaj — a potem tamtą usuwa,
#  6. mapuje lizner.pl i www.lizner.pl, jeśli domena jest zweryfikowana.
# Nie wypisuje żadnych tajnych wartości.

set -euo pipefail

REPO="pawel-li/next-payload-demo"
REGION="europe-west1"
DOMENA="lizner.pl"
SERWIS="lizner"
LIMIT_PLN=10
STARY_PROJEKT="dorabiaj"   # skąd skopiować zmienne usługi lizner

info() { printf '\n\033[1;36m▶ %s\033[0m\n' "$*"; }
ok()   { printf '  \033[32m✓\033[0m %s\n' "$*"; }
uwaga(){ printf '  \033[33m!\033[0m %s\n' "$*"; }
stop() { printf '\n\033[31m✗ %s\033[0m\n' "$*"; exit 1; }
# Świeżo założone zasoby IAM widzi z opóźnieniem — ponawiamy.
ponow() { local i; for i in 1 2 3 4 5 6; do "$@" >/dev/null 2>&1 && return 0; sleep 8; done; "$@" >/dev/null; }

# ── 1. Konto rozliczeniowe i projekt ──────────────────────────────────────
info "Konto rozliczeniowe"
BILLING=$(gcloud billing accounts list --filter=open=true --format='value(name.basename())' --limit=1)
[ -n "$BILLING" ] || stop "Brak aktywnego konta rozliczeniowego: https://console.cloud.google.com/billing/create"
WALUTA=$(gcloud billing accounts describe "$BILLING" --format='value(currencyCode)')
case "$WALUTA" in PLN) KWOTA="${LIMIT_PLN}PLN";; EUR) KWOTA="2.30EUR";; USD) KWOTA="2.50USD";; *) stop "Waluta $WALUTA — dopisz przelicznik (KWOTA).";; esac
ok "konto $BILLING ($WALUTA), limit $KWOTA miesięcznie"

info "Projekt"
PROJECT_ID="${PROJECT_ID:-}"
if [ -z "$PROJECT_ID" ]; then
  for kandydat in lizner lizner-pl "lizner-$(date +%s | tail -c 6)"; do
    if gcloud projects describe "$kandydat" >/dev/null 2>&1; then PROJECT_ID="$kandydat"; ok "używam istniejącego projektu $kandydat"; break; fi
    if BLAD=$(gcloud projects create "$kandydat" --name="lizner" 2>&1); then PROJECT_ID="$kandydat"; ok "założono projekt $kandydat"; break; fi
    uwaga "$kandydat: $(printf '%s' "$BLAD" | grep -v '^Create in progress' | head -2 | tr '\n' ' ')"
  done
fi
[ -n "$PROJECT_ID" ] || stop "Nie udało się założyć projektu (powód wyżej). Możesz podać własny: PROJECT_ID=… bash …"
gcloud config set project "$PROJECT_ID" >/dev/null 2>&1
NUMBER=$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')
gcloud billing projects link "$PROJECT_ID" --billing-account="$BILLING" >/dev/null
ok "projekt $PROJECT_ID (nr $NUMBER) podpięty do płatności"

# ── 2. API, obrazy, kubełki ────────────────────────────────────────────────
info "Włączam API (to trwa minutę)"
gcloud services enable run.googleapis.com artifactregistry.googleapis.com iam.googleapis.com \
  iamcredentials.googleapis.com sts.googleapis.com pubsub.googleapis.com storage.googleapis.com \
  cloudbilling.googleapis.com billingbudgets.googleapis.com cloudresourcemanager.googleapis.com \
  logging.googleapis.com siteverification.googleapis.com --project="$PROJECT_ID"
ok "API włączone"

info "Repozytorium obrazów"
gcloud artifacts repositories describe web --location="$REGION" >/dev/null 2>&1 \
  || ponow gcloud artifacts repositories create web --repository-format=docker --location="$REGION" --description="Obrazy lizner.pl"
cat > /tmp/lizner-cleanup.json <<'JSON'
[
  {"name": "zostaw-2-ostatnie", "action": {"type": "Keep"}, "mostRecentVersions": {"keepCount": 2}},
  {"name": "usun-starsze", "action": {"type": "Delete"}, "condition": {"tagState": "ANY", "olderThan": "1d"}}
]
JSON
ponow gcloud artifacts repositories set-cleanup-policies web --location="$REGION" --policy=/tmp/lizner-cleanup.json --no-dry-run
ok "repozytorium web (zostają 2 ostatnie obrazy)"

info "Konta serwisowe"
for sa in deployer web-runtime budget-cap; do
  gcloud iam service-accounts describe "$sa@$PROJECT_ID.iam.gserviceaccount.com" >/dev/null 2>&1 \
    || ponow gcloud iam service-accounts create "$sa" --display-name="$sa"
done
DEPLOYER="deployer@$PROJECT_ID.iam.gserviceaccount.com"
RUNTIME="web-runtime@$PROJECT_ID.iam.gserviceaccount.com"
for rola in roles/run.admin roles/artifactregistry.writer roles/pubsub.editor roles/logging.viewer; do
  ponow gcloud projects add-iam-policy-binding "$PROJECT_ID" --member="serviceAccount:$DEPLOYER" --role="$rola" --condition=None
done
for sa in web-runtime budget-cap; do
  ponow gcloud iam service-accounts add-iam-policy-binding "$sa@$PROJECT_ID.iam.gserviceaccount.com" --member="serviceAccount:$DEPLOYER" --role=roles/iam.serviceAccountUser
done
ponow gcloud projects add-iam-policy-binding "$PROJECT_ID" --member="serviceAccount:budget-cap@$PROJECT_ID.iam.gserviceaccount.com" --role=roles/billing.projectManager --condition=None
ok "deployer, web-runtime, budget-cap"

info "Kubełki: zdjęcia i kopie zapasowe"
MEDIA="$PROJECT_ID-media"; BACKUP="$PROJECT_ID-backup"
gcloud storage buckets describe "gs://$MEDIA" >/dev/null 2>&1 \
  || ponow gcloud storage buckets create "gs://$MEDIA" --location="$REGION" --uniform-bucket-level-access
ponow gcloud storage buckets add-iam-policy-binding "gs://$MEDIA" --member=allUsers --role=roles/storage.objectViewer
ponow gcloud storage buckets add-iam-policy-binding "gs://$MEDIA" --member="serviceAccount:$RUNTIME" --role=roles/storage.objectAdmin
ponow gcloud storage buckets add-iam-policy-binding "gs://$MEDIA" --member="serviceAccount:$DEPLOYER" --role=roles/storage.objectAdmin
gcloud storage buckets describe "gs://$BACKUP" >/dev/null 2>&1 \
  || ponow gcloud storage buckets create "gs://$BACKUP" --location="$REGION" --uniform-bucket-level-access
ponow gcloud storage buckets add-iam-policy-binding "gs://$BACKUP" --member="serviceAccount:$DEPLOYER" --role=roles/storage.objectAdmin
ok "gs://$MEDIA (publiczny odczyt), gs://$BACKUP (prywatny)"

# ── 3. Dostęp dla GitHub Actions ───────────────────────────────────────────
info "Dostęp dla GitHub Actions (bez kluczy)"
gcloud iam workload-identity-pools describe github --location=global >/dev/null 2>&1 \
  || ponow gcloud iam workload-identity-pools create github --location=global --display-name="GitHub Actions"
gcloud iam workload-identity-pools providers describe github --location=global --workload-identity-pool=github >/dev/null 2>&1 \
  || ponow gcloud iam workload-identity-pools providers create-oidc github --location=global --workload-identity-pool=github \
       --display-name="GitHub" --issuer-uri="https://token.actions.githubusercontent.com" \
       --attribute-mapping="google.subject=assertion.sub,attribute.repository=assertion.repository,attribute.ref=assertion.ref" \
       --attribute-condition="assertion.repository=='$REPO' && assertion.ref=='refs/heads/main'"
ponow gcloud iam service-accounts add-iam-policy-binding "$DEPLOYER" --role=roles/iam.workloadIdentityUser \
  --member="principalSet://iam.googleapis.com/projects/$NUMBER/locations/global/workloadIdentityPools/github/attribute.repository/$REPO"
WIF="projects/$NUMBER/locations/global/workloadIdentityPools/github/providers/github"
ok "tylko $REPO, tylko gałąź main"

# ── 4. Budżet z odcięciem ──────────────────────────────────────────────────
info "Budżet i limit"
gcloud pubsub topics describe budget-cap >/dev/null 2>&1 || ponow gcloud pubsub topics create budget-cap
ponow gcloud pubsub topics add-iam-policy-binding budget-cap --role=roles/pubsub.publisher --member="serviceAccount:billing-budget-alert@system.gserviceaccount.com"
NAZWA_BUDZETU="lizner.pl - limit $KWOTA"
if gcloud billing budgets list --billing-account="$BILLING" --billing-project="$PROJECT_ID" --format='value(displayName)' 2>/dev/null | grep -qxF "$NAZWA_BUDZETU"; then
  ok "budżet już istnieje"
else
  gcloud billing budgets create --billing-account="$BILLING" --billing-project="$PROJECT_ID" \
    --display-name="$NAZWA_BUDZETU" --budget-amount="$KWOTA" --filter-projects="projects/$NUMBER" \
    --threshold-rule=percent=0.5 --threshold-rule=percent=0.9 --threshold-rule=percent=1.0 \
    --notifications-rule-pubsub-topic="projects/$PROJECT_ID/topics/budget-cap" >/dev/null
  ok "budżet $KWOTA/miesiąc, maile przy 50%, 90% i 100%"
fi

# ── 5. Usługa lizner ze zmiennymi z projektu dorabiaj ──────────────────────
info "Usługa $SERWIS"
MA_ZMIENNE=$(gcloud run services describe "$SERWIS" --region="$REGION" --format=json 2>/dev/null \
  | jq -r '[.spec.template.spec.containers[0].env[]? | select(.name=="MONGODB_URI")] | length' 2>/dev/null || echo 0)
if [ "${MA_ZMIENNE:-0}" != "0" ]; then
  ok "usługa już ma zmienne"
else
  STARE=$(gcloud run services describe "$SERWIS" --project="$STARY_PROJEKT" --region="$REGION" --format=json 2>/dev/null || true)
  [ -n "$STARE" ] || stop "Nie znalazłem usługi $SERWIS w projekcie $STARY_PROJEKT, z której miałem skopiować zmienne."
  LISTA=$(printf '%s' "$STARE" | jq -r '[.spec.template.spec.containers[0].env[]? | select(.value != null) | "\(.name)=\(.value)"] | join("|")')
  printf '%s' "$LISTA" | grep -q 'MONGODB_URI=' || stop "Usługa w $STARY_PROJEKT nie ma MONGODB_URI."
  # Tymczasowy obraz Google — prawdziwy podmieni wdrożenie z GitHuba.
  gcloud run deploy "$SERWIS" --image=us-docker.pkg.dev/cloudrun/container/hello --region="$REGION" \
    --service-account="$RUNTIME" --allow-unauthenticated --max-instances=1 \
    --update-env-vars="^|^$LISTA" --quiet >/dev/null
  ok "zmienne skopiowane z projektu $STARY_PROJEKT ($(printf '%s' "$LISTA" | tr '|' '\n' | cut -d= -f1 | tr '\n' ' '))"
fi
RUN_URL=$(gcloud run services describe "$SERWIS" --region="$REGION" --format='value(status.url)')
ok "usługa: $RUN_URL"

# Dopiero gdy nowa usługa ma zmienne: sprzątanie w projekcie dorabiaj.
if gcloud run services describe "$SERWIS" --project="$STARY_PROJEKT" --region="$REGION" >/dev/null 2>&1; then
  gcloud run services delete "$SERWIS" --project="$STARY_PROJEKT" --region="$REGION" --quiet >/dev/null \
    && ok "usunięto usługę $SERWIS z projektu $STARY_PROJEKT" || uwaga "nie udało się usunąć $SERWIS z $STARY_PROJEKT"
  gcloud artifacts docker images delete "$REGION-docker.pkg.dev/$STARY_PROJEKT/web/$SERWIS" --delete-tags --quiet >/dev/null 2>&1 \
    && ok "usunięto obrazy $SERWIS z projektu $STARY_PROJEKT" || true
fi

# ── 6. Domena ──────────────────────────────────────────────────────────────
info "Domena $DOMENA"
ZWERYFIKOWANA=nie
gcloud domains list-user-verified --quiet --format='value(id)' 2>/dev/null | grep -qx "$DOMENA" && ZWERYFIKOWANA=tak
if [ "$ZWERYFIKOWANA" = tak ]; then
  for d in "$DOMENA" "www.$DOMENA"; do
    gcloud beta run domain-mappings describe --domain="$d" --region="$REGION" >/dev/null 2>&1 \
      || gcloud beta run domain-mappings create --service="$SERWIS" --domain="$d" --region="$REGION" --quiet >/dev/null \
      || uwaga "nie udało się zmapować $d"
  done
  ok "lizner.pl i www zmapowane — teraz rekordy DNS w rmt.pl"
else
  uwaga "$DOMENA nie jest jeszcze zweryfikowana: gcloud domains verify $DOMENA (rekord TXT w rmt.pl), potem uruchom skrypt ponownie."
fi

cat <<KONIEC

════════ SKOPIUJ OD TEJ LINII I WKLEJ DO CZATU ════════
GCP_PROJECT_ID=$PROJECT_ID
GCP_PROJECT_NUMBER=$NUMBER
GCP_WIF_PROVIDER=$WIF
GCP_DEPLOY_SA=$DEPLOYER
GCP_RUN_URL=$RUN_URL
BUCKET_MEDIA=$MEDIA
BUCKET_BACKUP=$BACKUP
BUDZET=$KWOTA
DOMENA_ZWERYFIKOWANA=$ZWERYFIKOWANA
════════ DO TEJ LINII (nic tu nie jest tajne) ════════
KONIEC
