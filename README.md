# MunPay

**Plată utilități biserici — Conferința Muntenia**

MunPay este o aplicație desktop locală pentru gestionarea și plata facturilor de utilități din portalul `muntenia.e-utilitati.ro`, cu verificare bancară în **BCR George Web**, validarea dovezilor PDF (inclusiv OCR local offline) și trimitere asistată către casieri pe **WhatsApp**.

## Principii de siguranță

- **100% local:** rulează exclusiv pe calculatorul tău — fără servere externe, fără abonamente și fără inteligență artificială.
- **Control total asupra plății:** nicio sumă nu pleacă din cont fără aprobarea ta biometrică (**amprentă / Face ID**) în **BCR George ID** pe telefon.
- **Verificare strictă a dovezii:** compară suma exactă, moneda, beneficiarul, IBAN-urile, referința, data și starea; pentru PDF-uri scanate rulează OCR offline local.
- **Protecție anti-plată dublă:** o plată oprită sau neclară se blochează automat până la verificarea stării și reia doar etapa lipsă.
- **Confidențialitate:** datele de autentificare sunt criptate cu mecanismul sistemului de operare (macOS Keychain / Windows DPAPI).

## Descărcare

Ultimele kituri de instalare sunt disponibile în [GitHub Releases](https://github.com/cipry0200/MunPay/releases/latest):

| Sistem de operare | Fișier |
| --- | --- |
| **macOS Apple Silicon** (`M1` / `M2` / `M3` / `M4`) | `MunPay-0.6.1-beta.2-mac-arm64.dmg` |
| **macOS Intel** | `MunPay-0.6.1-beta.2-mac-x64.dmg` |
| **Windows 10 / 11** (`64-bit`) | `MunPay-0.6.1-beta.2-win-x64.exe` |

Consultă [Ghidul rapid de instalare și utilizare](docs/ghid-instalare-pastori.md) pentru pașii de instalare (inclusiv prima deschidere pe macOS/Windows fără certificat comercial plătit).

## Dezvoltare locală

```bash
npm ci
npm run typecheck
npm test
npm run build
```

Kiturile de instalare sunt construite automat prin GitHub Actions la fiecare tag `v*` (`.github/workflows/release.yml`).
