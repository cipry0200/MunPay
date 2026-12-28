# Mentenanța manifestului de selectori (`selectors/muntenia-v1.json`)

Acest document descrie cum funcționează semnarea Ed25519 a manifestului pasiv de selectori, regulile stricte de custodie a cheii private, fluxul de actualizare și procedura de rollback.

## 1. Cum funcționează verificarea Ed25519

- Aplicația folosește două fișiere pereche pentru selectorii CSS/ARIA pasivi (portalul Muntenia, BCR George Web, WhatsApp Web):
  - `selectors/muntenia-v1.json` — manifestul în format JSON.
  - `selectors/muntenia-v1.json.sig` — semnătura Ed25519 în Base64 (exact 64 de octeți decodați), terminată cu newline.
- Cheia publică corespunzătoare (format SPKI PEM) este fixată în cod în `src/shared/selector-schema.ts`, constanta `MANIFEST_PUBLIC_KEY_PEM`.
- Serviciul `SelectorManifestService` (`src/main/browser/selector-manifest.ts`) aplică următoarele garanții:
  1. Verifică semnătura Ed25519 pe **octeții bruți** (exact cum sunt citiți de pe disc sau din rețea) înainte de `JSON.parse`. Orice modificare de un singur octet — inclusiv spații, reformatare JSON sau schimbarea terminațiilor de linie — invalidează semnătura.
  2. Validează obiectul parsat cu `SelectorManifestSchema` (Zod `.strict()`). Manifestul poate conține **doar** locatori CSS/ARIA pasivi, rute hash (`#/`) și markeri de text cunoscuți. Sunt respinse chei necunoscute și tipare precum `javascript:`, `<script`, `eval(`, `function(`, `=>` sau URL-uri `http(s)://`.
  3. Nu permite downgrade: un manifest de la distanță cu `manifestVersion` mai mic decât cel inclus în aplicație este respins.
- Instrumentul CLI pentru generare, semnare și verificare este `scripts/sign-manifest.mjs` (alias npm: `npm run sign:manifest -- ...`).

## 2. Reguli stricte de custodie a cheii private

- Cheia privată Ed25519 (format PKCS#8 PEM) se păstrează **strict în afara depozitului Git** (de exemplu pe un mediu criptat / manager de secrete offline, cu permisiuni de fișier `0600`).
- **Nu** comiteți niciodată cheia privată și **nu** o copiați în directorul proiectului.
- **Nu** partajați cheia privată prin e-mail, chat, issue-uri sau arhive de cod.
- **Nu** referențiați căi reale locale ale cheii în cod, documentație, teste sau mesaje de commit — folosiți exclusiv placeholder-e generice (ex. `/cale/externa/manifest-private.pem`).
- Scriptul de împachetare a codului sursă (`scripts/pack-source.mjs`) exclude automat fișierele `*.pem` și `*.key` ca măsură suplimentară de igienă, dar acest lucru nu înlocuiește păstrarea cheii în afara repo-ului.
- **Rotația cheii**: comanda `--keygen` creează o pereche nouă. Dacă schimbați cheia de semnare, noua cheie publică trebuie actualizată în `MANIFEST_PUBLIC_KEY_PEM` din `src/shared/selector-schema.ts` și livrată într-o versiune nouă a aplicației; versiunile anterioare vor respinge manifestele semnate cu o cheie necunoscută.

```bash
# Doar la inițializare sau rotație planificată — scrie cheia privată în afara repo-ului
node scripts/sign-manifest.mjs --keygen /cale/externa/manifest-private.pem
```

## 3. Flux pas cu pas pentru actualizarea selectorilor

1. **Păstrați o stare Git curată** și confirmați că modificarea de UI necesită actualizarea unui selector existent (nu o schimbare de logică de aplicație).
2. **Actualizați `selectors/muntenia-v1.json`**:
   - Modificați doar câmpurile permise de `SelectorManifestSchema` din `src/shared/selector-schema.ts`.
   - Nu eliminați și nu slăbiți câmpurile de siguranță (ex. `bannedActionTexts`, limitele de lungime sau de timeout).
   - Respectați formatarea JSON existentă (UTF-8, fără caractere invizibile).
3. **Incrementați versiunea și data**:
   - Creșteți `manifestVersion` (semver `MAJOR.MINOR.PATCH`, ex. `1.1.0` → `1.1.1`). Versiunea trebuie să fie ≥ versiunea inclusă anterior pentru a trece protecția anti-downgrade.
   - Actualizați `updatedAt` în format ISO-8601 UTC (ex. `"2026-12-25T12:00:00Z"`).
4. **Testați local pe fixture-uri / DOM sintetic**:
   - Validați noii selectori pe fixture-uri sintetice locale (fără date reale de utilizator, fără sesiuni reale în teste).
   - Dacă doriți o verificare rapidă a schemei înainte de semnare, verificați JSON-ul și câmpurile în raport cu `SelectorManifestSchema`.
5. **Resemnați manifestul cu cheia privată externă**:
   ```bash
   node scripts/sign-manifest.mjs --sign /cale/externa/manifest-private.pem selectors/muntenia-v1.json
   ```
   (sau echivalent: `npm run sign:manifest -- --sign /cale/externa/manifest-private.pem selectors/muntenia-v1.json`).
   Comanda suprascrie `selectors/muntenia-v1.json.sig`.
6. **Verificați semnătura cu `--verify`**:
   - Folosiți fișierul cu cheia publică corespunzătoare `MANIFEST_PUBLIC_KEY_PEM` păstrat în afara repo-ului (ex. `/cale/externa/manifest-public.pem`):
   ```bash
   node scripts/sign-manifest.mjs --verify /cale/externa/manifest-public.pem selectors/muntenia-v1.json selectors/muntenia-v1.json.sig
   ```
   - Rezultat așteptat: `Signature verification OK` (cod de ieșire `0`).
7. **Rulați testele și verificarea de tipuri**:
   ```bash
   npm test
   npm run typecheck
   ```
   Suita de teste verifică inclusiv validitatea semnăturii Ed25519 și conformitatea cu `SelectorManifestSchema` pentru fișierul `selectors/muntenia-v1.json` inclus în repo.

> **Notă:** Nu mai editați și nu mai reformatați `selectors/muntenia-v1.json` după pasul 5. Orice modificare ulterioară necesită repetarea pașilor 5–7.

## 4. Actualizare remote (opțional, opt-in)

Atunci când actualizarea la distanță este activată explicit în aplicație (`setRemoteEnabled(true)`):

- URL-ul manifestului trebuie să fie exclusiv `https://`.
- Semnătura este citită din antetul HTTP `x-manifest-signature` sau, în lipsa lui, din `<url>.sig`.
- După verificare și comparare semver, manifestul și semnătura sunt salvate atomic în directorul de cache local (`selectors-cache/muntenia-remote.json` și `selectors-cache/muntenia-remote.json.sig`).

## 5. Procedura de rollback

### A. În depozitul Git (verificare eșuată sau modificare nedorită înainte de livrare)

Reveniți imediat la ultima versiune bună și reverificați:

```bash
git checkout -- selectors/muntenia-v1.json selectors/muntenia-v1.json.sig
npm test
```

### B. În aplicație / la runtime (dacă un manifest remote provoacă erori în UI)

- Dezactivați actualizările remote (`SelectorManifestService.setRemoteEnabled(false)`) sau apelați `SelectorManifestService.rollbackToBundled()`.
- Ambele operațiuni reactivează imediat manifestul inclus `selectors/muntenia-v1.json` și șterg fișierele din cache (`muntenia-remote.json` și `muntenia-remote.json.sig`).
- Dacă fișierele din cache eșuează verificarea Ed25519 la pornire, aplicația efectuează automat fallback la manifestul inclus și înregistrează un avertisment în jurnal.

### C. Pentru un manifest remote deja publicat

Din cauza protecției anti-downgrade, republicarea unei versiuni cu `manifestVersion` mai mic nu va suprascrie o versiune mai mare deja activă. Procedura corectă este:

1. Restaurați conținutul anterior funcțional al manifestului.
2. Setați un `manifestVersion` **strict mai mare** (de exemplu, incrementare patch: `1.1.2` → `1.1.3`) și actualizați `updatedAt`.
3. Re-semnați cu `--sign`, verificați cu `--verify`, rulați `npm test` și abia apoi republicați perechea `.json` + `.sig`.
