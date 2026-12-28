# Format CSV pentru importul extrasului bancar

Importatorul CSV offline (`BatchImporter.previewStatementCsv` / `commitStatementCsv`) permite verificarea locală a tranzacțiilor din extrasul bancar **fără** a iniția plăți și **fără** a trimite mesaje WhatsApp.

## 1. Codificare și sintaxă

- **Codificare:** UTF-8 (cu sau fără BOM `\uFEFF`).
- **Separator:** detectat automat din primul rând ne-gol: `,` (virgulă) sau `;` (punct și virgulă).
- **Câmpuri cu ghilimele:** compatibil RFC-4180 (câmpurile care conțin separatorul, ghilimele escapate `""` sau sfârșituri de rând pot fi încadrate între `"..."`).
- **Sfârșit de rând:** `\r\n`, `\n` sau `\r`.

## 2. Anteturi de coloane acceptate

Anteturile sunt normalizate fără diacritice și insensibil la majuscule/minuscule.

| Câmp | Anteturi acceptate (RO / EN) | Obligatoriu |
| --- | --- | --- |
| Dată tranzacție | `Data`, `Data tranzactie`, `Data tranzactiei`, `Data inregistrare`, `Data contabila`, `Data operatiune`, `Data valuta`, `booking date`, `bookingDate`, `date`, `transaction date` | Da |
| Sumă cu semn | `Suma`, `Valoare`, `Amount`, `Suma tranzactie`, `Suma RON`, `Valoare RON` | Da (sau Debit/Credit) |
| Debit | `Debit`, `Iesiri`, `Suma debit`, `Cheltuieli`, `Plati` | Alternativ la `Suma` |
| Credit | `Credit`, `Intrari`, `Suma credit`, `Incasari` | Alternativ la `Suma` |
| Monedă | `Moneda`, `Valuta`, `Currency` (implicit `RON`; `LEI` se normalizează la `RON`) | Nu |
| Direcție | `Tip`, `Sens`, `Directie`, `Direction`, `Type` (`D`/`DR`/`debit`/`iesire`/`plata`, `C`/`CR`/`credit`/`intrare`/`incasare`) | Nu |
| Partener | `Partener`, `Beneficiar`, `Ordonator`, `Contraparte`, `Nume partener`, `Nume beneficiar`, `Counterparty`, `Counterparty name`, `Beneficiary`, `Name` | Nu |
| IBAN partener | `IBAN`, `IBAN partener`, `IBAN beneficiar`, `Cont partener`, `Cont beneficiar`, `Counterparty IBAN`, `Beneficiary IBAN` | Nu |
| Referință / Detalii | `Referinta`, `Detalii`, `Detalii plata`, `Explicatie`, `Descriere`, `Payment reference`, `Reference`, `Details`, `Description` | Nu |
| ID ordin bancar | `Nr ordin`, `Numar ordin`, `Ordin`, `ID tranzactie`, `ID ordin`, `Cod tranzactie`, `Bank order ID`, `Order ID`, `Transaction ID`, `Ref banca` | Nu |

## 3. Formate acceptate pentru dată și sumă

- **Dată:**
  - ISO: `YYYY-MM-DD` (ex.: `2026-12-25`)
  - Românesc cu punct: `DD.MM.YYYY` (ex.: `25.12.2026`)
  - Cu slash: `DD/MM/YYYY` (ex.: `25/12/2026`)
  - Componenta de oră de după spațiu sau `T` este ignorată. Datele calendaristice invalide (ex.: `31.02.2026`) sunt respinse.
- **Sumă (conversie exactă la `BigInt` bani, fără virgulă mobilă):**
  - Românesc: `1.234,56`, `1 234,56`, `250,00`, `-1.439,86`
  - Punct zecimal: `1234.56`, `1,234.56`, `-250.00`
  - Sufixele `RON`, `LEI`, `EUR`, `USD`, `GBP`, `CHF` și semnele Unicode minus (`−`, `–`, `—`) sunt acceptate.
  - Valorile cu mai mult de 2 zecimale nenule sunt respinse pentru a preveni erorile de scală.
- **Reguli Debit / Credit:**
  - Dacă există coloană de sumă cu semn: valorile negative devin `debit`, cele pozitive devin `credit` (exceptând cazul în care există coloană explicită de direcție).
  - Dacă există coloane separate `Debit` și `Credit`: exact una trebuie să fie nenulă pe fiecare rând.
  - `amountBani` este stocat ca magnitudine întreagă pozitivă (ex.: `"123456"`), însoțit de `direction: "debit" | "credit"`.

## 4. Deduplicare (amprentă SHA-256)

Pentru fiecare rând se calculează o amprentă deterministă SHA-256 peste:

```text
bookingDate | direction | amountBani | CURRENCY | NORMALIZED_IBAN | normalized_reference | ORDER_ID
```

Duplicatele sunt detectate atât **în interiorul aceluiași fișier CSV**, cât și față de rândurile deja salvate în SQLite (`imported_statement_entries`).

## 5. Reguli de potrivire

Pentru rândurile ne-duplicate de tip `debit` în moneda `RON`:
- se verifică suma exactă folosind `hasExactDebitRonAmount`;
- se verifică referința delimitată folosind `hasExactBoundedReference` (sau ID-ul de ordin bancar exact / numărul facturii);
- dacă rândul conține un IBAN partener, acesta trebuie să coincidă cu IBAN-ul destinație al transferului/facturii.

Rezultat per rând:
- **`exact`** — o singură potrivire unică;
- **`ambiguous`** — mai multe potriviri candidate (necesită alegere explicită);
- **`unmatched`** — nicio potrivire (sau rând `credit` / monedă non-`RON`);
- **`duplicate`** — amprentă SHA-256 deja existentă sau repetată în fișier.

## 6. Exemple

### Virgulă, sumă cu semn
```csv
Data,Suma,Moneda,Beneficiar,IBAN,Detalii plata,Nr ordin
2026-12-20,-1234.56,RON,"BISERICA ADVENTISTA ZIUA SAPTEA CM",RO98RNCB0074029236240001,"ENEL/0236/2489",DR00000000000001
```

### Punct și virgulă, coloane Debit/Credit separate
```csv
Data tranzactiei;Debit;Credit;Valuta;Partener;IBAN partener;Referinta;Numar ordin
20.12.2026;1.234,56;;RON;"BISERICA ADVENTISTA ZIUA SAPTEA CM";RO98RNCB0074029236240001;APA/0236/9911;DR00000000000002
```

## 7. Garanții de siguranță

- `previewStatementCsv` este strict read-only.
- `commitStatementCsv` salvează doar deciziile validate cu amprenta SHA-256 potrivită în baza locală și nu apelează niciodată adaptorul bancar sau WhatsApp.
