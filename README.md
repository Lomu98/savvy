# Savvy

App personale per tracciare entrate e spese, impostare budget mensili per categoria, gestire movimenti ricorrenti e vedere il saldo nel tempo. È una PWA installabile sul telefono, con i dati sincronizzati in tempo reale su tutti i tuoi dispositivi tramite Firebase.

Nessun framework, nessuna build: HTML, CSS e JavaScript puri (ES modules). Il backend è Firebase (Authentication con Google Sign-In + Firestore come database).

## Struttura del progetto

```
savvy/
├── index.html              markup della pagina
├── styles.css               tutti gli stili
├── app.js                   logica dell'app (stato, viste, grafici, Firebase)
├── firebase-config.js       le chiavi del TUO progetto Firebase (da compilare)
├── manifest.json            manifest PWA (icona, nome, colori)
├── sw.js                    service worker (cache dell'app shell per l'uso offline)
├── firestore.rules          regole di sicurezza del database (solo il proprietario legge/scrive i propri dati)
├── icon-192.png / icon-512.png / icon-512-maskable.png / apple-touch-icon.png
├── package.json             solo per uno script di sviluppo locale (nessuna dipendenza)
├── vercel.json               header di cache per Vercel
└── .gitignore
```

## Telefono, tablet e desktop

La stessa app si adatta alla larghezza dello schermo (nessun codice separato, cambiano solo layout e viste):

| Larghezza | Layout |
|---|---|
| sotto 768px (telefono) | tabbar in basso, pulsante **+** flottante, fogli che salgono dal basso |
| 768–1199px (tablet) | barra laterale stretta con icone, contenuto a tutta larghezza, fogli come finestre centrate |
| da 1200px (desktop) | barra laterale estesa, griglie a più colonne, grafici più larghi |

Da 768px in su, in più:

- **Movimenti** è una tabella con ricerca, filtri (tipo, categoria, periodo, importo), ordinamento per colonna, riepilogo dei risultati e azioni di riga (modifica, elimina con doppio clic).
- **Statistiche** mostra confronti col mese precedente, entrate/uscite degli ultimi 12 mesi, spesa cumulata nel mese (con budget e mese precedente), ciambella per categoria e dettaglio per categoria con lo stato del budget. I grafici hanno tooltip al passaggio del mouse.
- **Importa / Esporta CSV** (dalla tabella Movimenti). L'export rispetta i filtri attivi ed è pensato per Excel in italiano (`;` come separatore, virgola decimale, UTF-8). L'import riconosce anche `,` e tab, date `gg/mm/aaaa`, importi con segno e file Windows-1252; mostra un'anteprima, salta i movimenti già presenti (stessa data, importo, categoria e nota) e crea le categorie nuove. Colonne: `Data`, `Tipo` (Spesa/Entrata), `Categoria`, `Importo`, `Nota`; senza `Tipo` le spese devono avere importo negativo.

## Ricorrenti e previsione

Ogni ricorrente può avere un **termine** (mai, dopo N scadenze, in una data) e può **cambiare nel tempo**: dal dettaglio, *Modifica* permette di impostare un nuovo importo valido da una data in poi (le scadenze già registrate non cambiano). Nei documenti Firestore questo si traduce nei campi opzionali `endDate`, `changes` (`[{ from, amount }]`), `overrides` (`{ "aaaa-mm-gg": importo }`) e `skips` (`["aaaa-mm-gg"]`); le ricorrenti esistenti continuano a funzionare senza modifiche.

La vista **Previsione** (voce nella barra laterale; da telefono si apre da *Ricorrenti → Previsione mensile*) proietta le ricorrenti attive sui prossimi 6–24 mesi e le somma ai movimenti già registrati, anche con data futura. La matrice (da telefono, una scheda per mese) ha le sezioni **Entrate** e **Uscite**, ciascuna divisa in **In programma** (scadenze delle ricorrenti e movimenti già inseriti con data futura) ed **Effettuate** (i movimenti già registrati, uno per riga), poi il **Saldo** del mese e quello progressivo, con il relativo grafico. Toccando una scadenza si può cambiarne l'importo solo per quella o da lì in poi, saltarla o terminare la ricorrente prima di essa. Il "saldo di partenza" è salvato solo su questo dispositivo. Le spese variabili (spesa, benzina…) non vengono previste.

## 1. Creare il progetto Firebase

1. Vai su [console.firebase.google.com](https://console.firebase.google.com) e accedi con il tuo account Google.
2. **Crea un progetto** (es. "savvy"). Puoi disattivare Google Analytics, non serve.
3. Nella pagina del progetto, clicca l'icona **`</>`** ("Aggiungi app" → Web) per registrare una app web. Non serve Firebase Hosting: basta registrare l'app.
4. Copia i valori mostrati in `firebaseConfig` (apiKey, authDomain, projectId, storageBucket, messagingSenderId, appId) e incollali in **`firebase-config.js`**, sostituendo i placeholder.
5. Nel menu laterale vai su **Authentication** → scheda **Sign-in method** → abilita **Google** come provider → salva.
6. Sempre nel menu laterale vai su **Firestore Database** → **Crea database** → scegli una regione (una vicina, es. `eu-west` per l'Europa) → puoi partire in modalità di produzione, tanto il passo successivo imposta le regole corrette.
7. Nella scheda **Regole** di Firestore, incolla il contenuto del file `firestore.rules` di questo progetto e clicca **Pubblica**. Questo garantisce che solo tu (autenticato con il tuo Google account) possa leggere o scrivere i tuoi dati — nessun altro, anche conoscendo l'URL dell'app, può vedere le tue spese.

A questo punto il backend è pronto e gratuito (il piano Spark di Firebase copre ampiamente un utilizzo personale).

## 2. Provare l'app in locale

I moduli ES (`import`/`export` usati in `app.js`) richiedono che la pagina sia servita via `http://`, non aperta come file (`file://`) — altrimenti il browser blocca gli import per motivi di sicurezza. Serve quindi un piccolo server locale:

```bash
cd savvy
npm run dev
```

Questo avvia un server statico su `http://localhost:4173` (usa `npx serve`, non richiede installazioni). Apri quell'indirizzo nel browser, accedi con Google e inizia ad aggiungere spese.

Se non hai Node.js installato: puoi scaricarlo da [nodejs.org](https://nodejs.org) (versione LTS), oppure usare in alternativa `python3 -m http.server 4173`.

## 3. Creare la repository su GitHub

Il progetto è già inizializzato come repository Git locale (con un primo commit). Per pubblicarlo su GitHub:

```bash
cd savvy

# Se non l'hai già fatto, crea la repo vuota su GitHub da https://github.com/new
# (NON aggiungere README/licenza/.gitignore lì: esistono già qui)

git remote add origin https://github.com/<tuo-utente>/savvy.git
git branch -M main
git push -u origin main
```

In alternativa, se hai la GitHub CLI (`gh`) installata e autenticata:

```bash
cd savvy
gh repo create savvy --private --source=. --remote=origin --push
```

## 4. Deploy su Vercel

**Opzione A — dashboard (più semplice):**

1. Vai su [vercel.com](https://vercel.com), accedi (puoi usare il tuo account GitHub).
2. **Add New → Project** → seleziona la repo `savvy` che hai appena creato.
3. Framework Preset: lascialo su **Other** (è un sito statico, non serve alcuna build command né output directory diversa dalla root).
4. Clicca **Deploy**.

**Opzione B — CLI:**

```bash
npm i -g vercel
cd savvy
vercel        # segue un wizard interattivo, poi:
vercel --prod
```

Al termine otterrai un URL tipo `https://savvy.vercel.app`, servito in HTTPS — condizione necessaria perché il service worker e l'installazione come PWA funzionino.

### Un passaggio importante dopo il primo deploy

Firebase Authentication accetta login solo da **domini autorizzati**. Il dominio Vercel che ti viene assegnato non è autorizzato di default:

1. Copia il dominio del deploy (es. `savvy.vercel.app`, oppure il tuo dominio personalizzato se ne colleghi uno).
2. Firebase Console → **Authentication** → **Settings** → **Authorized domains** → **Add domain** → incolla il dominio.
3. Ricarica la pagina: ora "Accedi con Google" funzionerà anche in produzione.

(`localhost` è già autorizzato di default, per questo il test in locale al punto 2 funziona senza bisogno di questo passaggio.)

## 5. Installare l'app sul telefono

Apri l'URL Vercel dal browser del telefono:

- **iPhone (Safari):** tocca l'icona di condivisione → "Aggiungi alla schermata Home".
- **Android (Chrome):** menu ⋮ → "Installa app" (o "Aggiungi a schermata Home").

Da questo momento l'icona sulla home apre l'app in una finestra a schermo intero, senza barra del browser. Il service worker mette in cache l'interfaccia per un avvio rapido anche offline; le scritture fatte offline vengono messe in coda da Firestore e sincronizzate automaticamente al ritorno della connessione.

## Note su sicurezza e costi

- Le chiavi in `firebase-config.js` **non sono segrete**: identificano pubblicamente il progetto Firebase, non danno accesso ai dati. La protezione reale sono le regole in `firestore.rules` (solo `request.auth.uid` autenticato può leggere/scrivere il proprio percorso `users/{uid}/...`) — verifica sempre di averle pubblicate prima di considerare i dati al sicuro.
- Il piano gratuito di Firebase (Spark) e quello di Vercel (Hobby) coprono comodamente un uso personale come questo; non dovresti incontrare costi a meno di un utilizzo molto più intenso o di funzionalità aggiuntive.
- Se in futuro vuoi condividere l'app con altre persone (es. un partner), la struttura dati è già pronta: ogni utente Google che accede ottiene automaticamente il proprio spazio isolato sotto `users/{suo-uid}/...`, senza modifiche al codice.

## Personalizzazione

- **Entrate e uscite**: la vista "Movimenti" ha un toggle Uscite/Entrate; la Home mostra il saldo netto del mese (entrate meno uscite) e le Statistiche confrontano l'andamento delle due negli ultimi 6 mesi.
- **Categorie**: quelle di base sono negli array `DEFAULT_EXPENSE_CATEGORIES` / `DEFAULT_INCOME_CATEGORIES` in `app.js` (badge colore, nome, slug), con colori da variabili CSS in `styles.css` (`--cat-*` / `--inc-*`) coordinate tra chiaro e scuro. Puoi anche crearne di nuove direttamente dall'app (tocca "+ Nuova" nel selettore categoria): vengono salvate in Firestore sotto `users/{uid}/categories` con un colore libero, non serve toccare il codice.
- **Movimenti ricorrenti**: sia spese che entrate (es. stipendio) supportano una cadenza a scelta (ogni N settimane, mesi o anni) e una data di prossima scadenza; quando ne aggiungi uno viene proposto finché non lo confermi, poi la scadenza avanza automaticamente della cadenza impostata.
- **Soglie di avviso budget**: funzione `statusForPct` in `app.js` (attualmente: verde sotto l'80%, giallo all'80–99%, rosso dal 100%).
- **Tema**: la app segue automaticamente il tema chiaro/scuro del sistema operativo (`prefers-color-scheme`).
