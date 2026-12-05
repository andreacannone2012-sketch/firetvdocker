# Telecomando Fire TV (ADB)

Controlla le Fire TV di casa dal browser. Nessun cloud: il contenitore parla con le TV via ADB sulla LAN.

## Deploy su ZimaOS
1. Abilita il Debug ADB sulle TV (la guida nell'app spiega come).
2. Copia questa cartella sul NAS, ad esempio in `/DATA/AppData/firetv-remote/src/`.
3. Modifica `docker-compose.yml`: nomi e IP delle TV (`TV1_*`, `TV2_*`).
4. Dal terminale ZimaOS (SSH):
   `cd /DATA/AppData/firetv-remote/src && docker compose up -d --build`
5. Apri `http://IP-DEL-NAS:8099` dal telefono. La guida si apre da sola se nessuna TV è collegata.

Le chiavi ADB stanno in `/DATA/AppData/firetv-remote/android`: l'autorizzazione sulla TV serve una volta sola.

## Personalizzare le app
Copia `app/apps.default.json` in `/DATA/AppData/firetv-remote/config/apps.json` e modificalo
(`package`, opzionale `activity`, `color`, `label`). Si rilegge a ogni apertura della pagina.

## Immagine automatica con GitHub Actions
1. Crea un repository GitHub e carica il contenuto di questa cartella (ramo `main`).
2. A ogni push, `.github/workflows/docker.yml` costruisce l'immagine (amd64 e arm64) e la pubblica su `ghcr.io/<utente>/<repo>`.
3. Dopo la prima build, su GitHub apri Packages > il pacchetto > Package settings > Change visibility > Public, così ZimaOS può scaricarla senza login.
4. In `docker-compose.zimaos.yml` sostituisci `TUO_UTENTE/NOME_REPO` (minuscolo) e importalo in ZimaOS: App Store > Installa un'app personalizzata > Importa.

## Funzioni extra (menu «Altro»)
- **Installa APK sulla TV**: scegli un `.apk` dal telefono, viene caricato sul contenitore e installato con `adb install`. Al termine puoi aggiungere l'app alla barra con un tocco. Limite di dimensione: variabile `MAX_APK_MB` (default 600). Solo APK singoli, non `.xapk`/`.apkm`.
- **Schermo della TV**: `adb screencap`, con tasto Aggiorna, modalità Live e Salva. I contenuti protetti da DRM (Netflix, Prime Video) possono risultare neri.
- **Dettatura**: nella tastiera tocca «Dettatura», poi il microfono della tastiera del telefono. Dopo una pausa di circa un secondo il testo viene inviato alla TV. Gli accenti diventano lettere semplici (limite di `adb input text`).
