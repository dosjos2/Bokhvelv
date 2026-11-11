# Bokhvelv

En privat, lokal bokoversikt bygget med ASP.NET Core 8. Prosjektet er et førsteutkast: biblioteket lagres i `App_Data`, og webgrensesnittet er tilgjengelig på localhost.

## Kjør lokalt

```powershell
cd .\Bokhvelv
dotnet run
```

Åpne URL-en som vises i terminalen. Data og importerte EPUB-filer lagres lokalt under `App_Data`; ta sikkerhetskopi av denne mappen.

## Konfigurasjon (`appsettings.json`)

`appsettings.json` og `appsettings.Development.json` ligger i `.gitignore` fordi de inneholder hemmeligheter. Opprett `appsettings.json` i prosjektmappen med disse egenskapene (`appsettings.Development.json` kan overstyre dem lokalt):

```json
{
  "Logging": { "LogLevel": { "Default": "Information", "Microsoft.AspNetCore": "Warning" } },
  "AllowedHosts": "*",
  "GoogleBooks": { "ApiKey": "" },
  "GoogleDrive": { "ClientId": "" },
  "Authentication": {
    "AllowedEmails": [ "dinadresse@gmail.com" ],
    "Google": { "ClientId": "", "ClientSecret": "" }
  },
  "Gmail": {
    "SmtpHost": "smtp.gmail.com",
    "SmtpPort": 587,
    "Username": "",
    "From": "",
    "AppPassword": ""
  },
  "Mcp": { "Enabled": true, "ApiKey": "" }
}
```

- `GoogleBooks:ApiKey`: API-nøkkel for Google Books-oppslag.
- `GoogleDrive:ClientId`: OAuth-klient-ID for Drive-import.
- `Authentication:AllowedEmails`, `Authentication:Google:ClientId` og `ClientSecret`: Google-innlogging og hvilke e-postadresser som får tilgang.
- `Gmail:*`: SMTP-oppsett for Send til Kindle.
- `Mcp:Enabled` (standard `true`) og `Mcp:ApiKey`: MCP-endepunktet for bokverktøy.

## Funksjoner i utkastet

- «Leser nå» fremhever én aktiv bok i biblioteket. Velg boken i bokskjemaet eller med «Les nå» i lesekøen. Kortet lar deg avslutte lesingen eller markere boken som lest med inneværende leseår.
- Årsstatistikken viser gjennomsnittlig sider per kalenderdag hittil i år og median sidetall for bøker lest i år. Bare kjente, positive sidetall inngår; dager telles fra 1. januar til og med i dag.
- Legg til og rediger bøker, søk/sorter etter tittel, forfatter, sjanger og sidetall, grupper etter forfatter eller serie, og marker lest/ulest og e-bok/fysisk/begge.
- Søk opp metadata fra Google Books med Open Library som reservekilde ved kvote-/tjenestefeil, og skann ISBN-13-strekkoder i en nettleser med kameratilgang.
- Open Library-oppslag inkluderer sidetall når tjenesten har dem. **Synk Open Library** oppdaterer tilgjengelige metadata for bøkene i biblioteket og viser fremdrift; synkroniseringen går med omtrent ett oppslag per sekund for å følge tjenestens retningslinjer.
- Statistikksiden oppsummerer leste bøker, sidetall for leste bøker og hele samlingen, lesestatus, formater, forfattere og sjangre. Summer for sidetall bygger på metadata som er registrert i biblioteket.
- Filtrer hovedbiblioteket på alle bøker, bare leste eller bare uleste.
- EPUB-opplastinger deles automatisk i små parallelle batcher. Enkeltfiler opp til 240 MB støttes.
- Coverbilder fra Open Library og Google Books lagres lokalt i `App_Data/covers` når bøker lagres, og eksisterende coverbilder caches automatisk. Nettleseren bruker deretter de lokale bildene.
- Importer EPUB-filer fra maskinen, en synkronisert Drive-mappe eller direkte fra en valgt Google Drive-mappe og undermapper. Metadata behandles parallelt, ISBN kan suppleres fra nettkilder, og like titler med samme forfatter hoppes over. EPUB-filnavn beholdes, og ved navnekollisjon legges et løpenummer til før filtypen.
- Importer en CSV-liste fra et annet bibliotek eller et regneark. Forventede kolonner er `title` (eller `name`), `author`, `isbn`, `genre`, `format` og `read`.
- Importer en Kindle-bokliste fra en Amazon-CSV. Bøker merkes som Kindle-bøker og kan vises med Kindle-filteret; eksisterende titler kobles til i stedet for å dupliseres.
- Opprett ønskelister, marker utvalgte ebøker og send til en Kindle-adresse i Gmail-batcher.

## Metadata og importbegrensninger

Google Books Books API brukes først for offentlige bokoppslag (ingen brukerkonto kreves for dette). Ved feil, rate limit eller ingen treff forsøker Bokhvelv Open Library automatisk. Resultater caches i seks timer for å redusere trafikk; Open Library ber om caching og fraråder bruk som bulk-backend. Google Books-dokumentasjonen beskriver API-nøkler/OAuth og volumsøk: <https://developers.google.com/books/docs/v1/using>.
For å sette opp Google Books API-nøkkel: opprett en nøkkel i Google Cloud, aktiver Books API for prosjektet, og fyll inn `GoogleBooks:ApiKey` i `appsettings.json`. Ikke del eller sjekk inn nøkkelen offentlig.

Amazon tilbyr ikke en generell offentlig API eller standard CSV-eksport for hele Kindle-biblioteket. Kindle-importen i Bokhvelv bruker derfor en CSV-fil du selv velger, med en tittelfeltkolonne (`title`, `book title`, `product title`, `product name` eller lignende); forfatter (`author`/`creator`) og ASIN er valgfrie. Importen lagrer ikke Amazon-innlogging. Hvis Amazon-filen ikke inneholder en bokliste, kan du lage en CSV med disse kolonnene fra din egen oversikt. Selve Kindle-bøkene lastes ikke ned; e-bokfiler må velges/lastes opp separat.

### Direkte import fra Google Drive

Drive-importen bruker en innebygd mappevisning som støtter rot-navigasjon, visning av filer og valg av flere mapper. Den går gjennom alle undermapper og importerer EPUB-filer fra de valgte mappene. Krever **Google Drive API** aktivert og en OAuth 2.0-klient av typen **Web application**. API-nøkkel, Google Picker API og project number trengs ikke. OAuth Client ID starter Google-innloggingen og gir appen et tilgangstoken etter ditt samtykke; det trengs ingen Client secret. I `appsettings.json`, fyll inn:

- `GoogleDrive:ClientId`: OAuth-klient-ID for webappen. Legg til appens opprinnelse under **Authorized JavaScript origins** (for standard `dotnet run`, vanligvis `https://localhost:7277`; bruk porten som står i terminalen).

Når du har logget inn og gitt lesetilgang, kan du navigere fra **Min disk**, velge én eller flere mapper og trykke **Importer valgte mapper**. EPUB-er i undermapper tas med, og overlappende valgte mapper gir ikke dobbelt import fra Drive-listingen. Tilgangstokenet brukes i nettleseren og lagres ikke av appen. Testbrukere kan måtte legges til i OAuth-samtykkeskjermen mens appen er i testmodus.

Open Library API: <https://openlibrary.org/developers/api>.

## Send til Kindle med Gmail

SMTP-verdiene kan fylles inn i `Gmail`-delen av `appsettings.json`:

```json
"Gmail": {
  "SmtpHost": "smtp.gmail.com",
  "SmtpPort": 587,
  "Username": "dinadresse@gmail.com",
  "From": "dinadresse@gmail.com",
  "AppPassword": "ditt-app-passord"
}
```

Google krever tofaktorautentisering for App Passwords, og anbefaler «Sign in with Google» når det er mulig: <https://support.google.com/mail/answer/185833>. Bruk bare en dedikert App Password, aldri hovedpassordet ditt. Ikke del eller sjekk inn `appsettings.json` etter at du har fylt inn hemmeligheter. Kindle-adressen må være godkjent som avsender i Amazon-innstillingene. Utsendingsfunksjonen legger bare ved EPUB-filer som er importert i Bokhvelv; batcher holdes konservativt under 20 MB med rom for e-postkoding.

EPUB-posisjoner er ikke en standardisert verdi i EPUB-filer og varierer mellom leseapper. Feltet kan fylles inn manuelt; ISBN, sidetall og annen metadata hentes når kilden har dem.

Dette utkastet er for personlig bruk på localhost, ikke eksponering på internett: det har ikke brukerinnlogging, flerbrukerstøtte eller kryptert datalager. Kameraskanning krever kameratilgang, og BarcodeDetector-støtte varierer mellom nettlesere; ISBN kan også tastes inn manuelt.
