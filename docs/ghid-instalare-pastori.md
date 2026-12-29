# Ghid rapid de instalare și utilizare — **MunPay**

**MunPay** (*Utilități Conferința Muntenia*) este o aplicație desktop simplă pentru gestionarea și plata facturilor de utilități ale bisericilor din Conferința Muntenia (`muntenia.e-utilitati.ro`), cu pregătirea și verificarea dovezilor BCR George și trimitere asistată către casieri pe WhatsApp.

> **Siguranță și confidențialitate:** Aplicația rulează **100% local pe calculatorul tău**, fără servere externe, fără abonamente și fără inteligență artificială. Niciun ban nu pleacă din cont fără aprobarea ta biometrică (**amprentă / Face ID**) în aplicația **BCR George ID** de pe telefon.

---

## 1. Cerințe minime

- **macOS:** Apple Silicon (`M1`/`M2`/`M3`/`M4` — fișierul `MunPay-0.6.1-beta.2-mac-arm64.dmg`) sau Intel (`MunPay-0.6.1-beta.2-mac-x64.dmg`). Poți verifica rapid din meniul ** → Despre acest Mac** (*About This Mac*).
- **Windows:** Windows 10 / 11 pe 64 de biți (`MunPay-0.6.1-beta.2-win-x64.exe`).
- **Browser instalat:** Google Chrome (recomandat) sau Microsoft Edge. Pe **Windows 10/11**, Microsoft Edge este deja preinstalat (nu trebuie instalat separat). Pe **macOS**, Safari nu poate fi folosit pentru automatizare — dacă nu ai încă **Google Chrome** (sau Edge) instalat, MunPay pornește normal, dar afișează **`Browser neconfigurat`** în stânga jos până instalezi Google Chrome în *Applications (Aplicații)* și apeși **Setări → Verifică din nou** (sau repornești MunPay).
- **Telefon:** BCR George ID activ pentru aprobarea plăților.
- **Totul inclus în kit:** Toate celelalte componente (motorul aplicației, baza de date locală, citirea automată PDF/OCR română & engleză și selectorii semnați) sunt incluse direct în kit — nu este nevoie de Python, Node.js sau OCR instalat separat.

---

## 2. Instalare pe macOS

1. Deschide fișierul **`MunPay-0.6.1-beta.2-mac-arm64.dmg`** (sau varianta `mac-x64` pentru Mac-uri Intel mai vechi).
2. Trage iconița **MunPay** în folderul **Applications (Aplicații)**.
3. **Prima deschidere (normal pentru aplicații fără certificat comercial Apple):**
   - Dacă macOS afișează mesajul că dezvoltatorul nu poate fi verificat, apasă **OK / Terminat** (*Done*) — **nu** apăsa *Mută în Coș* (*Move to Trash*).
   - Deschide **Setări sistem → Intimitate și securitate** (*System Settings → Privacy & Security*), derulează jos la mesajul despre **MunPay** și apasă **Deschide oricum** (*Open Anyway*), apoi confirmă cu parola/Touch ID.
   - Acest pas se face **o singură dată**, la prima pornire.

---

## 3. Instalare pe Windows

1. Descarcă fișierul **`MunPay-0.6.1-beta.2-win-x64.exe`**. Dacă browserul blochează descărcarea unei aplicații noi fără semnătură comercială:
   - în **Microsoft Edge**: apasă **`...`** lângă fișier → **Păstrează** (*Keep*) → **Afișați mai multe** (*Show more*) → **Păstrează oricum** (*Keep anyway*);
   - în **Google Chrome**: deschide **Descărcări** (`Ctrl+J`) → **Păstrează fișierul suspect** (*Keep unverified file*) → **Păstrează oricum** (*Keep anyway*).
2. Rulează fișierul **`MunPay-0.6.1-beta.2-win-x64.exe`**.
3. **Prima rulare (normal pentru aplicații nesemnate comercial):**
   - Dacă apare ecranul albastru **Windows protected your PC (SmartScreen)**, apasă **Mai multe informații** (*More info*) și apoi **Rulați oricum** (*Run anyway*).
4. Urmează pașii instalatorului; la final vei avea scurtătură **MunPay** pe Desktop și în meniul Start.

---

## 4. Configurare inițială (3–4 minute)

1. La prima deschidere, **MunPay** îți cere în 4 pași simpli:
   - conectarea contului de portal **`muntenia.e-utilitati.ro`** (poți explora înainte și **Modul demonstrativ**, cu date fictive). La prima conectare, Chrome se deschide cu datele precompletate și **„Păstrează-mă conectat”** deja bifat — confirmă verificarea de securitate și apasă **„Intră în cont”**; apoi **MunPay** păstrează sesiunea activă automat în fundal;
   - asocierea **bisericilor și casierilor** descoperiți din portal;
   - **ID-ul de utilizator BCR George (sau Alias)** (salvat criptat exclusiv în Keychain / Credential Manager pe calculatorul tău — parola și aprobarea rămân mereu pe telefon). **Cum îl găsești rapid (Android & iOS):**
     1. Deschide aplicația **George** de pe telefon.
     2. Apasă pe **Profil** (iconița sau poza ta din colțul din dreapta sus).
     3. Intră la **Autentificare și semnare**.
     4. Apasă pe prima rubrică de sus, **ID utilizator și alias**, apoi copiază **ID-ul de utilizator** (sau **Alias-ul**, dacă ți-ai configurat unul). *ID-ul de utilizator există la orice cont BCR; alias-ul este opțional — MunPay acceptă oricare dintre ele.*
   - opțional, preferința **WhatsApp**: **Mod sigur** (recomandat — pregătește mesajul și PDF-ul, iar tu apeși *Trimite*).
2. Starea browserului (`Browser pregătit` / `Browser neconfigurat`) apare în colțul din stânga jos (și poate fi verificată din **Setări → Browser pentru portal și George**), iar numerele de telefon ale casierilor și opțiunile pentru locațiile plătite personal se gestionează din **Setări → Biserici, Casieri și Șabloane WhatsApp**.

---

## 5. Prima plată asistată

1. În secțiunea **Facturi**, apasă **Actualizează facturi**, apoi selectează factura (sau mai multe facturi) dorită.
2. Verifică fereastra **Verificare înainte de plată**: beneficiar, IBAN destinație, sumă exactă, referință și comutatorul **Mesaj WhatsApp către casier**.
3. Apasă **Confirmă și deschide George**:
   - se deschide Chrome izolat pentru BCR George;
   - autentifică-te și aprobă transferul cu **amprentă / Face ID** în **George ID** pe telefon;
   - **MunPay** identifică tranzacția confirmată, descarcă automat dovada PDF, verifică datele local (inclusiv OCR offline pentru PDF-uri scanate) și încarcă dovada pe portalul `muntenia.e-utilitati.ro`.
4. Dacă ai lăsat activat **Mesaj WhatsApp către casier**, la final primești fereastra gata pregătită pentru trimitere.
5. Dacă o plată se întrerupe la mijloc (de ex. internet picat), aplicația blochează automat replata și îți arată în **Istoric și Dovezi** butonul **Verifică starea** pentru a recupera doar pasul lipsă.

---

## 6. Dovezi locale și backup criptat

- **Organizare automată:** Dovezile salvate local sunt păstrate curat în `Documente/UtilitatiMuntenia/Dovezi/<An>/<Biserică>/<LL Luna>/<Furnizor>_<NrFactură>.pdf` (accesibile direct din **Setări → Deschide folder**).
- **Autocurățare inteligentă:** Implicit după **30 de zile** (configurabil în Setări: `7 / 30 / 90 zile` sau `Permanent`), dovezile deja confirmate pe portal se curăță local ca să nu ocupe spațiu — dar rămân oricând accesibile la un click din **Istoric și Dovezi → Deschide de pe portal**.
- **Mutare pe alt calculator:** Din **Setări → Copie de siguranță criptată → Exportă** poți salva un fișier `.muntenia-backup` protejat cu parolă (fără parole bancare sau sesiuni active).
- **Asistență rapidă:** Dacă întâmpini o problemă, folosește **Setări → Raport diagnostic → Copiază raport** (elimină automat datele personale, IBAN-urile și parolele înainte de copiere).
