// Savvy — app di tracciamento spese personali.
// Backend: Firebase Authentication (Google Sign-In) + Firestore.
// Ogni utente autenticato legge/scrive solo sotto users/{uid}/... —
// vedi firestore.rules per l'applicazione lato server di questa regola.

import { initializeApp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import {
  getAuth, GoogleAuthProvider, signInWithPopup, signOut, onAuthStateChanged
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import {
  initializeFirestore, persistentLocalCache, persistentMultipleTabManager,
  collection, doc, addDoc, setDoc, updateDoc, deleteDoc, writeBatch, getDocs,
  onSnapshot, query, where, orderBy
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { FIREBASE_CONFIG } from "./firebase-config.js";

(function () {
  "use strict";

  /* ============================= VIEWPORT ACCORCIATO (iOS 26, app installata) ============================= */
  // Con la barra di stato "black-translucent" (icone installate prima del
  // passaggio a "default"), iOS 26 accorcia il viewport dell'altezza della
  // barra di stato senza spostarlo: resta una striscia in fondo che la
  // pagina non può disegnare (vedi styles.css, --viewport-gap).
  // Il bug c'è solo se la pagina sta anche sotto la barra di stato (safe
  // area superiore > 0): con "default" la barra è fuori dalla pagina e i
  // 48px in meno sono corretti. Si misura solo in verticale (screen è
  // sempre riferito al portrait su iOS) e a tastiera chiusa (scarto ≤ 64px).
  var isStandalone = !!navigator.standalone || matchMedia("(display-mode: standalone)").matches;
  function safeAreaTop() {
    var p = document.createElement("div");
    p.style.cssText = "position:fixed;visibility:hidden;padding-top:env(safe-area-inset-top)";
    document.body.appendChild(p);
    var v = parseFloat(getComputedStyle(p).paddingTop) || 0;
    p.remove();
    return v;
  }
  function updateViewportGap() {
    var gap = 0;
    var portrait = Math.abs(window.innerWidth - screen.width) < 2;
    var missing = screen.height - window.innerHeight;
    if (isStandalone && portrait && missing > 0 && missing <= 64 && safeAreaTop() > 0) gap = missing;
    document.documentElement.style.setProperty("--viewport-gap", gap + "px");
  }
  updateViewportGap();
  window.addEventListener("resize", updateViewportGap);
  window.addEventListener("pageshow", updateViewportGap);

  /* ============================= DATA ============================= */
  var DEFAULT_EXPENSE_CATEGORIES = [
    { slug: "alimentari",  name: "Alimentari",      color: "var(--cat-alimentari)" },
    { slug: "trasporti",   name: "Trasporti",       color: "var(--cat-trasporti)" },
    { slug: "casa",        name: "Casa e bollette", color: "var(--cat-casa)" },
    { slug: "svago",       name: "Svago",           color: "var(--cat-svago)" },
    { slug: "salute",      name: "Salute",          color: "var(--cat-salute)" },
    { slug: "shopping",    name: "Shopping",        color: "var(--cat-shopping)" },
    { slug: "abbonamenti", name: "Abbonamenti",     color: "var(--cat-abbonamenti)" },
    { slug: "altro",       name: "Altro",           color: "var(--cat-altro)" }
  ];
  var DEFAULT_INCOME_CATEGORIES = [
    { slug: "stipendio",     name: "Stipendio",     color: "var(--inc-stipendio)" },
    { slug: "freelance",     name: "Freelance",     color: "var(--inc-freelance)" },
    { slug: "regali",        name: "Regali",        color: "var(--inc-regali)" },
    { slug: "rimborsi",      name: "Rimborsi",      color: "var(--inc-rimborsi)" },
    { slug: "investimenti",  name: "Investimenti",  color: "var(--inc-investimenti)" },
    { slug: "altro-entrata", name: "Altro",         color: "var(--inc-altro)" }
  ];
  function allCategories(){ return DEFAULT_EXPENSE_CATEGORIES.concat(DEFAULT_INCOME_CATEGORIES).concat(state.customCategories); }
  function getCategories(kind){
    kind = kind || "expense";
    var defaults = kind === "income" ? DEFAULT_INCOME_CATEGORIES : DEFAULT_EXPENSE_CATEGORIES;
    var custom = state.customCategories.filter(function(c){ return (c.kind || "expense") === kind; });
    return defaults.concat(custom);
  }
  function catByslug(slug){ return allCategories().find(function(c){ return c.slug === slug; }) || DEFAULT_EXPENSE_CATEGORIES[DEFAULT_EXPENSE_CATEGORIES.length-1]; }
  function catInitial(slug){ return catByslug(slug).name.charAt(0).toUpperCase(); }
  function slugify(s){
    return s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "")
      .replace(/[^a-z0-9]+/g, "-").replace(/(^-+|-+$)/g, "") || "categoria";
  }
  function uniqueCategorySlug(name){
    var base = slugify(name), slug = base, n = 2;
    var existing = allCategories();
    while (existing.some(function(c){ return c.slug === slug; })) { slug = base + "-" + n; n++; }
    return slug;
  }

  /* ============================= STATE ============================= */
  var state = {
    expenses: [],
    incomes: [],
    budgets: {},
    recurring: [],
    customCategories: [],
    currentMonth: monthKeyFromDate(new Date()),
    currentView: "home",
    listType: "expense",
    listFilter: "all",
    // Filtri e ordinamento della tabella dei movimenti (schermi larghi).
    tbl: { type: "all", q: "", cat: "all", min: "", max: "", period: "month", sort: "date", dir: "desc", limit: 100 }
  };
  var toastTimer = null;

  // Date sempre nel fuso locale: toISOString() restituirebbe la data UTC,
  // che in Italia tra mezzanotte e l'1/2 di notte è ancora "ieri".
  function isoFromDate(d){ return d.getFullYear() + "-" + pad2(d.getMonth()+1) + "-" + pad2(d.getDate()); }
  function todayISO(){ return isoFromDate(new Date()); }
  function monthKeyFromDate(d){ return isoFromDate(d).slice(0,7); }
  function pad2(n){ return String(n).padStart(2,"0"); }
  function daysInMonth(year, month){ return new Date(year, month, 0).getDate(); } // month: 1-12
  function addMonths(ym, delta){
    var parts = ym.split("-"); var y = parseInt(parts[0],10); var m = parseInt(parts[1],10);
    var d = new Date(y, m - 1 + delta, 1);
    return d.getFullYear() + "-" + pad2(d.getMonth()+1);
  }
  function formatMoney(n){
    n = Number(n) || 0;
    return n.toLocaleString("it-IT", { style: "currency", currency: "EUR" });
  }
  function formatMonthLabel(ym){
    var parts = ym.split("-");
    var d = new Date(parseInt(parts[0],10), parseInt(parts[1],10) - 1, 1);
    return d.toLocaleDateString("it-IT", { month: "long", year: "numeric" });
  }
  function formatDayHeading(iso){
    var d = new Date(iso + "T00:00:00");
    var s = d.toLocaleDateString("it-IT", { weekday: "long", day: "numeric", month: "long" });
    return s.charAt(0).toUpperCase() + s.slice(1);
  }
  // L'anno compare solo se diverso da quello corrente (utile per le
  // scadenze annuali e per lo storico).
  function formatShortDate(iso){
    var d = new Date(iso + "T00:00:00");
    var opts = { day: "numeric", month: "short" };
    if (d.getFullYear() !== new Date().getFullYear()) opts.year = "numeric";
    return d.toLocaleDateString("it-IT", opts);
  }
  // Classe colore per un saldo: zero resta neutro, non "positivo".
  function signClass(n){ return n < 0 ? "negative" : n > 0 ? "positive" : ""; }

  function expensesForMonth(ym){
    return state.expenses.filter(function(e){ return typeof e.date === "string" && e.date.slice(0,7) === ym; });
  }
  function incomesForMonth(ym){
    return state.incomes.filter(function(e){ return typeof e.date === "string" && e.date.slice(0,7) === ym; });
  }
  function totalOf(list){ return list.reduce(function(s,e){ return s + (Number(e.amount) || 0); }, 0); }
  function sumByCategory(list){
    var map = {};
    list.forEach(function(e){ map[e.category] = (map[e.category] || 0) + (Number(e.amount) || 0); });
    return map;
  }
  function statusForPct(pct){
    if (pct >= 1) return "critical";
    if (pct >= 0.8) return "warning";
    return "good";
  }
  function statusIcon(status){
    if (status === "critical") return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 9v4M12 17h.01"/><path d="M10.3 3.9 2 18a2 2 0 0 0 1.7 3h16.6A2 2 0 0 0 22 18L13.7 3.9a2 2 0 0 0-3.4 0Z"/></svg>';
    if (status === "warning") return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 8v5M12 16h.01"/><circle cx="12" cy="12" r="9"/></svg>';
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12.5 9 17l11-11"/></svg>';
  }
  function statusLabel(status){
    if (status === "critical") return "Oltre budget";
    if (status === "warning") return "Vicino al limite";
    return "Sotto controllo";
  }
  // Sicuro sia nel testo sia dentro attributi tra virgolette.
  var HTML_ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  function escapeHtml(s){
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return HTML_ESCAPES[c]; });
  }
  // I colori finiscono dentro style="…": si accettano solo hex o var(--token).
  function safeColor(c){
    return /^#[0-9a-f]{3,8}$/i.test(c) || /^var\(--[a-z0-9-]+\)$/.test(c) ? c : "var(--cat-altro)";
  }
  // Colore del testo (chiaro o scuro) con il miglior contrasto sullo sfondo
  // dato, che può essere un hex o una var(--token) del tema corrente:
  // i colori delle categorie (soprattutto quelli scelti dall'utente) possono
  // essere tanto chiari da rendere illeggibile il bianco.
  function readableTextOn(color) {
    var hex = color;
    var m = /^var\((--[a-z0-9-]+)\)$/.exec(color);
    if (m) hex = getComputedStyle(document.documentElement).getPropertyValue(m[1]).trim();
    var h = /^#([0-9a-f]{3}|[0-9a-f]{6})/i.exec(hex);
    if (!h) return "#fff";
    var s = h[1].length === 3 ? h[1].replace(/./g, "$&$&") : h[1];
    var lum = [0, 2, 4].map(function (i) {
      var c = parseInt(s.substr(i, 2), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    });
    var L = 0.2126 * lum[0] + 0.7152 * lum[1] + 0.0722 * lum[2];
    var vsWhite = 1.05 / (L + 0.05), vsDark = (L + 0.05) / 0.0556;
    return vsWhite >= vsDark ? "#fff" : "#111";
  }
  // Importo → testo per un campo di input, con la virgola decimale ("" se 0).
  function formatAmountInput(n){
    return n ? String(n).replace(".", ",") : "";
  }
  // Accetta sia "12,50" sia "12.50" (e "1.234,50"); NaN se non è un numero.
  function parseAmount(str){
    var s = String(str || "").replace(/[\s€]/g, "");
    if (s.indexOf(",") !== -1) s = s.replace(/\./g, "").replace(",", ".");
    if (!/^\d*\.?\d*$/.test(s) || s === "" || s === ".") return NaN;
    return Number(s);
  }

  /* ============================= FIREBASE ============================= */
  var firebaseApp = initializeApp(FIREBASE_CONFIG);
  var auth = getAuth(firebaseApp);
  var dbFs;
  try {
    // Enables offline persistence: writes queue locally while offline and
    // sync automatically once the connection returns. The multi-tab manager
    // keeps persistence working when the app is open in more than one tab.
    dbFs = initializeFirestore(firebaseApp, {
      localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() })
    });
  } catch (e) {
    dbFs = initializeFirestore(firebaseApp, {});
  }

  var currentUser = null;
  var unsubTransactions = [], unsubOthers = [];
  var loadedFromMonth = null;
  var syncError = "";

  function userCollection(name){ return collection(dbFs, "users", currentUser.uid, name); }
  function userDoc(name, id){ return doc(dbFs, "users", currentUser.uid, name, id); }

  onAuthStateChanged(auth, function (user) {
    document.getElementById("bootScreen").hidden = true;
    if (user) {
      currentUser = user;
      showApp(user);
      subscribeAll();
    } else {
      currentUser = null;
      unsubscribeAll();
      state.tbl.period = "month"; // la finestra "tutto lo storico" non sopravvive al logout
      showAuthScreen();
    }
  });

  document.getElementById("googleSignInBtn").addEventListener("click", function () {
    var btn = this;
    btn.disabled = true;
    document.getElementById("authStatus").textContent = "Accesso in corso…";
    signInWithPopup(auth, new GoogleAuthProvider()).catch(function (err) {
      btn.disabled = false;
      document.getElementById("authStatus").textContent = describeAuthError(err);
    });
  });

  function describeAuthError(err) {
    var code = err && err.code;
    if (code === "auth/popup-closed-by-user" || code === "auth/cancelled-popup-request") return "";
    if (code === "auth/unauthorized-domain") return "Questo dominio non è autorizzato: aggiungilo in Firebase Console → Authentication → Settings → Authorized domains.";
    return "Accesso non riuscito. Riprova.";
  }

  function showAuthScreen() {
    document.getElementById("authScreen").hidden = false;
    document.getElementById("app").hidden = true;
    document.getElementById("googleSignInBtn").disabled = false;
    document.getElementById("authStatus").textContent = "";
  }
  // Le foto profilo Google (lh3.googleusercontent.com/...) accettano un
  // suffisso dimensione/ritaglio: "=s<px>-c" forza un crop quadrato pieno
  // sul contenuto, invece del semplice ridimensionamento (che per foto non
  // quadrate lascia margini vuoti attorno all'immagine).
  function googleCropUrl(url, size) {
    return url.replace(/=s\d+(-c)?$/, "") + "=s" + size + "-c";
  }
  function showApp(user) {
    document.getElementById("authScreen").hidden = true;
    document.getElementById("app").hidden = false;
    var btn = document.getElementById("accountBtn");
    btn.textContent = "";
    if (user.photoURL) {
      var img = document.createElement("img");
      img.src = googleCropUrl(user.photoURL, 96);
      img.alt = "";
      img.referrerPolicy = "no-referrer";
      btn.appendChild(img);
    } else {
      btn.textContent = (user.displayName || user.email || "?").charAt(0).toUpperCase();
    }
  }

  document.getElementById("accountBtn").addEventListener("click", openAccountSheet);
  function openAccountSheet() {
    var user = currentUser;
    if (!user) return;
    var html = '<h3 style="text-align:center">Account</h3>' +
      '<p style="text-align:center;font-size:13.5px;color:var(--ink-secondary);margin-bottom:20px">' + escapeHtml(user.email || "") + '</p>' +
      '<button type="button" class="btn-danger" id="signOutBtn">Esci</button>';
    openSheet(html);
    document.getElementById("signOutBtn").addEventListener("click", function () {
      closeSheet();
      signOut(auth);
    });
  }

  /* ============================= DB LAYER (Firestore) ============================= */
  // Gli errori dei listener (es. permission-denied se le regole non sono
  // pubblicate) finiscono nel banner di stato invece di essere ignorati.
  function onSyncError(err) {
    syncError = err && err.code === "permission-denied"
      ? "Accesso ai dati negato: verifica di aver pubblicato le regole Firestore."
      : "Sincronizzazione non riuscita. I dati mostrati potrebbero non essere aggiornati.";
    updateStatusBanner();
  }
  function clearSyncError() {
    if (!syncError) return;
    syncError = "";
    updateStatusBanner();
  }

  // Si scaricano i movimenti da `loadedFromMonth` in poi (futuri inclusi).
  // Se si naviga più indietro, la finestra si allarga: niente tetto fisso
  // che faccia sparire in silenzio i mesi più vecchi.
  function subscribeTransactions(fromMonth) {
    unsubTransactions.forEach(function (u) { u(); });
    loadedFromMonth = fromMonth;
    unsubTransactions = ["expenses", "incomes"].map(function (name) {
      var q = query(userCollection(name), where("date", ">=", fromMonth + "-01"), orderBy("date", "desc"));
      return onSnapshot(q, function (snap) {
        state[name] = snap.docs.map(function (d) { return Object.assign({ id: d.id }, d.data()); });
        clearSyncError();
        renderCurrentView();
      }, onSyncError);
    });
  }
  // Il grafico dell'andamento mostra i 6 mesi fino a quello visualizzato
  // (12 sugli schermi larghi). Quando serve andare più indietro si allarga
  // la finestra di altri 6 mesi, così navigare mese per mese non fa
  // riscaricare i dati a ogni passo.
  function ensureLoadedFrom(month) {
    var needed = addMonths(month, isWide() ? -11 : -5);
    if (currentUser && loadedFromMonth && needed < loadedFromMonth) subscribeTransactions(addMonths(needed, -6));
  }
  // Tutto lo storico (filtro "Tutto" della tabella e controllo dei duplicati).
  var ALL_HISTORY_FROM = "1900-01";

  function subscribeAll() {
    unsubscribeAll();
    subscribeTransactions(addMonths(state.currentMonth, -11));

    unsubOthers.push(onSnapshot(userCollection("budgets"), function (snap) {
      var map = {};
      snap.docs.forEach(function (d) { var data = d.data(); map[d.id] = Number(data.limit) || 0; });
      state.budgets = map;
      renderCurrentView();
    }, onSyncError));

    unsubOthers.push(onSnapshot(userCollection("recurring"), function (snap) {
      state.recurring = snap.docs.map(function (d) { return Object.assign({ id: d.id }, d.data()); });
      renderCurrentView();
    }, onSyncError));

    unsubOthers.push(onSnapshot(userCollection("categories"), function (snap) {
      state.customCategories = snap.docs.map(function (d) {
        var data = d.data();
        return { slug: d.id, name: String(data.name || "Categoria"), color: safeColor(data.color), kind: data.kind || "expense", custom: true };
      });
      renderCurrentView();
    }, onSyncError));
  }
  function unsubscribeAll() {
    unsubTransactions.concat(unsubOthers).forEach(function (u) { u(); });
    unsubTransactions = [];
    unsubOthers = [];
    loadedFromMonth = null;
    syncError = "";
    updateStatusBanner();
    state.expenses = []; state.incomes = []; state.budgets = {}; state.recurring = []; state.customCategories = [];
  }

  function dbAddExpense(data) {
    return addDoc(userCollection("expenses"), data).catch(function () { showToast("Non salvato: controlla la connessione."); });
  }
  function dbDeleteExpense(id) {
    return deleteDoc(userDoc("expenses", id)).catch(function () { showToast("Eliminazione non riuscita."); });
  }
  function dbAddIncome(data) {
    return addDoc(userCollection("incomes"), data).catch(function () { showToast("Non salvato: controlla la connessione."); });
  }
  function dbDeleteIncome(id) {
    return deleteDoc(userDoc("incomes", id)).catch(function () { showToast("Eliminazione non riuscita."); });
  }
  function dbSetBudget(slug, limitVal) {
    return setDoc(userDoc("budgets", slug), { category: slug, limit: limitVal }).catch(function () { showToast("Budget non salvato."); });
  }
  function dbAddRecurring(data) {
    return addDoc(userCollection("recurring"), data).catch(function () { showToast("Non salvato: controlla la connessione."); });
  }
  function dbUpdateRecurring(id, data) {
    return updateDoc(userDoc("recurring", id), data).catch(function () { showToast("Aggiornamento non riuscito."); });
  }
  function dbDeleteRecurring(id) {
    return deleteDoc(userDoc("recurring", id)).catch(function () { showToast("Eliminazione non riuscita."); });
  }
  function txCollectionName(kind) { return kind === "income" ? "incomes" : "expenses"; }
  // Aggiorna un movimento esistente. Se ne cambia il tipo (spesa ↔ entrata)
  // il documento va spostato nell'altra collezione: creazione della copia e
  // cancellazione dell'originale in un'unica scrittura atomica.
  function dbUpdateTransaction(tx, newKind, changes) {
    var write;
    if (tx.kind === newKind) {
      write = updateDoc(userDoc(txCollectionName(newKind), tx.id), changes);
    } else {
      var batch = writeBatch(dbFs);
      batch.set(doc(userCollection(txCollectionName(newKind))), Object.assign({}, tx.data, changes));
      batch.delete(userDoc(txCollectionName(tx.kind), tx.id));
      write = batch.commit();
    }
    return write.catch(function () { showToast("Modifica non salvata: controlla la connessione."); });
  }
  // Registra il movimento e fa avanzare la scadenza in un'unica scrittura
  // atomica: se una delle due fallisse, la ricorrente verrebbe riproposta.
  function dbApplyRecurring(kind, txData, recurringId, recurringUpdate) {
    var batch = writeBatch(dbFs);
    batch.set(doc(userCollection(kind === "income" ? "incomes" : "expenses")), txData);
    batch.update(userDoc("recurring", recurringId), recurringUpdate);
    return batch.commit().then(function () { return true; }, function () {
      showToast("Non salvato: controlla la connessione.");
      return false;
    });
  }
  function dbAddCategory(slug, name, color, kind) {
    return setDoc(userDoc("categories", slug), { name: name, color: color, kind: kind || "expense" }).catch(function () { showToast("Categoria non salvata."); });
  }

  /* ============================= STATUS BANNER ============================= */
  function updateStatusBanner() {
    var banner = document.getElementById("offlineBanner");
    var msg = !navigator.onLine
      ? "Sei offline: le modifiche verranno sincronizzate automaticamente quando torni online."
      : syncError;
    banner.hidden = !msg;
    banner.textContent = msg;
  }
  window.addEventListener("online", updateStatusBanner);
  window.addEventListener("offline", updateStatusBanner);

  /* ============================= TOAST / SHEET ============================= */
  function showToast(msg) {
    var t = document.getElementById("toast");
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.hidden = true; }, 2200);
  }
  var sheetOverlay = document.getElementById("sheetOverlay");
  var sheetEl = document.getElementById("sheet");
  var sheetContent = document.getElementById("sheetContent");
  var sheetReturnFocus = null;

  // Il focus va al contenitore, non al primo campo: su iOS aprire la
  // tastiera in automatico sposterebbe il layout sotto il dito.
  function openSheet(html) {
    if (sheetOverlay.hidden) sheetReturnFocus = document.activeElement;
    sheetContent.innerHTML = html;
    var title = sheetContent.querySelector("h3");
    if (title) {
      title.id = "sheetTitle";
      sheetEl.setAttribute("aria-labelledby", "sheetTitle");
    } else {
      sheetEl.removeAttribute("aria-labelledby");
    }
    sheetEl.style.transform = "";
    sheetOverlay.hidden = false;
    document.documentElement.classList.add("sheet-open");
    sheetEl.focus({ preventScroll: true });
  }
  function closeSheet() {
    sheetOverlay.hidden = true;
    document.documentElement.classList.remove("sheet-open");
    sheetContent.innerHTML = "";
    if (sheetReturnFocus && document.body.contains(sheetReturnFocus)) sheetReturnFocus.focus({ preventScroll: true });
    sheetReturnFocus = null;
  }
  sheetOverlay.addEventListener("click", function (e) {
    if (e.target === sheetOverlay) closeSheet();
  });

  // Esc chiude; Tab resta all'interno del foglio finché è aperto.
  document.addEventListener("keydown", function (e) {
    if (sheetOverlay.hidden) return;
    if (e.key === "Escape") { closeSheet(); return; }
    if (e.key !== "Tab") return;
    var focusables = Array.prototype.filter.call(
      sheetEl.querySelectorAll("button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled])"),
      function (n) { return n.offsetParent !== null; }
    );
    if (!focusables.length) { e.preventDefault(); return; }
    var first = focusables[0], last = focusables[focusables.length - 1];
    if (e.shiftKey && (document.activeElement === first || document.activeElement === sheetEl)) {
      e.preventDefault(); last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault(); first.focus();
    }
  });

  // Trascinando la maniglia verso il basso oltre una soglia il foglio si chiude.
  (function () {
    var handle = document.getElementById("sheetHandle");
    var startY = null, dy = 0;
    handle.addEventListener("pointerdown", function (e) {
      startY = e.clientY; dy = 0;
      handle.setPointerCapture(e.pointerId);
      sheetEl.classList.add("dragging");
    });
    handle.addEventListener("pointermove", function (e) {
      if (startY === null) return;
      dy = Math.max(0, e.clientY - startY);
      sheetEl.style.transform = "translateY(" + dy + "px)";
    });
    function endDrag() {
      if (startY === null) return;
      startY = null;
      sheetEl.classList.remove("dragging");
      if (dy > 80) closeSheet(); else sheetEl.style.transform = "";
    }
    handle.addEventListener("pointerup", endDrag);
    handle.addEventListener("pointercancel", endDrag);
  })();

  // Pulsante di eliminazione a due tocchi: il primo arma, il secondo
  // conferma; se non si conferma entro 3 secondi torna allo stato iniziale.
  function wireConfirmButton(btn, onConfirm) {
    var original = btn.textContent, timer = null;
    btn.addEventListener("click", function () {
      if (btn.dataset.armed === "1") { clearTimeout(timer); onConfirm(); return; }
      btn.dataset.armed = "1";
      btn.textContent = "Tocca di nuovo per confermare";
      timer = setTimeout(function () { btn.dataset.armed = ""; btn.textContent = original; }, 3000);
    });
  }

  /* ============================= NAVIGATION ============================= */
  function setView(view) {
    state.currentView = view;
    document.querySelectorAll(".view").forEach(function (v) { v.classList.toggle("active", v.id === "view-" + view); });
    document.querySelectorAll(".tab-btn").forEach(function (b) {
      var active = b.dataset.view === view;
      b.classList.toggle("active", active);
      if (active) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current");
    });
    document.getElementById("views").scrollTop = 0;
    renderCurrentView();
  }
  document.querySelectorAll(".tab-btn").forEach(function (btn) {
    btn.addEventListener("click", function () { setView(btn.dataset.view); });
  });
  function openAddForCurrentView() {
    if (state.currentView === "recurring") { openAddRecurringSheet("expense"); return; }
    var listKind = isWide() ? state.tbl.type : state.listType;
    var kind = (state.currentView === "list" && listKind === "income") ? "income" : "expense";
    openAddTransactionSheet(kind);
  }
  document.getElementById("fabAdd").addEventListener("click", openAddForCurrentView);
  document.getElementById("topbarAdd").addEventListener("click", openAddForCurrentView);

  // Da 768px in su l'app diventa una dashboard (barra laterale, tabella,
  // griglie): il markup delle viste cambia, quindi al superamento della
  // soglia si ridisegna. Sul telefono resta tutto com'era.
  var wideMq = window.matchMedia("(min-width: 768px)");
  function isWide() { return wideMq.matches; }
  wideMq.addEventListener("change", function () { ensureLoadedFrom(state.currentMonth); renderCurrentView(); });
  // I grafici SVG si disegnano alla larghezza reale del contenitore.
  var lastChartWidth = window.innerWidth, resizeTimer = null;
  window.addEventListener("resize", function () {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(function () {
      if (window.innerWidth === lastChartWidth) return;
      lastChartWidth = window.innerWidth;
      if (isWide() && (state.currentView === "stats" || state.currentView === "forecast")) renderCurrentView();
    }, 150);
  });

  function goToMonth(ym) {
    state.currentMonth = ym;
    ensureLoadedFrom(ym);
    updateMonthLabel(); renderCurrentView();
  }
  document.getElementById("prevMonthBtn").addEventListener("click", function () { goToMonth(addMonths(state.currentMonth, -1)); });
  document.getElementById("nextMonthBtn").addEventListener("click", function () { goToMonth(addMonths(state.currentMonth, 1)); });
  document.getElementById("goToTodayBtn").addEventListener("click", function () { goToMonth(monthKeyFromDate(new Date())); });
  function updateMonthLabel() {
    document.getElementById("monthLabel").textContent = formatMonthLabel(state.currentMonth);
    document.getElementById("goToTodayBtn").hidden = (state.currentMonth === monthKeyFromDate(new Date()));
  }

  function renderCurrentView() {
    if (state.currentView === "home") renderHome();
    else if (state.currentView === "list") renderList();
    else if (state.currentView === "stats") renderStats();
    else if (state.currentView === "budget") renderBudget();
    else if (state.currentView === "recurring") renderRecurring();
    else if (state.currentView === "forecast") renderForecast();
  }

  /* ============================= CATEGORY PICKER (shared) ============================= */
  var CATEGORY_COLOR_PALETTE = ["#b76e3d","#5a6b78","#8a5a3f","#3f8f5f","#8f4a5a","#6b7a4f","#4a4a63","#6f6b63","#4f8f8a","#b78a3f"];
  function randomCategoryColor(){ return CATEGORY_COLOR_PALETTE[Math.floor(Math.random() * CATEGORY_COLOR_PALETTE.length)]; }

  function categoryGridHtml(selectedSlug, name, kind) {
    var grid = '<div class="cat-grid" id="' + name + '" role="group" aria-label="Categoria">' + getCategories(kind).map(function (c) {
      var selected = c.slug === selectedSlug;
      return '<button type="button" class="cat-opt' + (selected ? " selected" : "") + '" aria-pressed="' + selected + '" data-slug="' + escapeHtml(c.slug) + '">' +
        '<span class="cat-dot" style="background:' + safeColor(c.color) + '"></span><span>' + escapeHtml(c.name) + '</span></button>';
    }).join("") +
      '<button type="button" class="cat-opt cat-opt-add" data-slug="__add__"><span class="cat-dot-add" aria-hidden="true">+</span><span>Nuova</span></button>' +
      '</div>';
    var form = '<div class="new-cat-form" id="' + name + 'NewCat" hidden>' +
      '<div class="new-cat-form-row">' +
        '<input type="text" class="new-cat-name" placeholder="Nome categoria" maxlength="30" aria-label="Nome nuova categoria" enterkeyhint="done">' +
        '<input type="color" class="new-cat-color" value="' + randomCategoryColor() + '" aria-label="Colore categoria">' +
      '</div>' +
      '<div class="new-cat-actions">' +
        '<button type="button" class="btn-ghost new-cat-cancel">Annulla</button>' +
        '<button type="button" class="btn-primary new-cat-save">Crea</button>' +
      '</div></div>';
    return grid + form;
  }
  function wireCategoryGrid(gridId, onSelect, kind) {
    kind = kind || "expense";
    var grid = document.getElementById(gridId);
    var form = document.getElementById(gridId + "NewCat");

    function selectOpt(opt) {
      grid.querySelectorAll(".cat-opt:not(.cat-opt-add)").forEach(function (o) {
        o.classList.remove("selected");
        o.setAttribute("aria-pressed", "false");
      });
      opt.classList.add("selected");
      opt.setAttribute("aria-pressed", "true");
      onSelect(opt.dataset.slug);
    }
    function wireOpt(opt) {
      opt.addEventListener("click", function () { selectOpt(opt); });
    }
    grid.querySelectorAll(".cat-opt[data-slug]:not(.cat-opt-add)").forEach(wireOpt);

    var addOpt = grid.querySelector(".cat-opt-add");
    addOpt.addEventListener("click", function () {
      form.hidden = false;
      form.querySelector(".new-cat-name").focus();
    });
    form.querySelector(".new-cat-cancel").addEventListener("click", function () { form.hidden = true; addOpt.focus(); });
    // Il campo sta dentro il <form> del movimento: Invio qui deve creare
    // la categoria, non inviare il movimento.
    form.querySelector(".new-cat-name").addEventListener("keydown", function (e) {
      if (e.key !== "Enter") return;
      e.preventDefault();
      form.querySelector(".new-cat-save").click();
    });
    form.querySelector(".new-cat-save").addEventListener("click", function () {
      var name = form.querySelector(".new-cat-name").value.trim();
      var color = form.querySelector(".new-cat-color").value;
      if (!name) { showToast("Inserisci un nome per la categoria."); return; }
      var slug = uniqueCategorySlug(name);
      var newCat = { slug: slug, name: name, color: color, kind: kind, custom: true };
      state.customCategories.push(newCat);
      dbAddCategory(slug, name, color, kind);

      var tile = document.createElement("button");
      tile.type = "button";
      tile.className = "cat-opt";
      tile.dataset.slug = slug;
      tile.innerHTML = '<span class="cat-dot" style="background:' + safeColor(color) + '"></span><span>' + escapeHtml(name) + '</span>';
      grid.insertBefore(tile, addOpt);
      wireOpt(tile);
      selectOpt(tile);

      form.hidden = true;
      form.querySelector(".new-cat-name").value = "";
      tile.focus({ preventScroll: true });
      showToast("Categoria creata");
    });
  }

  /* ============================= ADD TRANSACTION SHEET ============================= */
  // Ultima categoria usata per tipo, ricordata tra un avvio e l'altro.
  // localStorage può non essere disponibile (navigazione privata ecc.).
  function readLastCategory(kind) {
    try { return localStorage.getItem("savvy.lastCategory." + kind); } catch (e) { return null; }
  }
  function saveLastCategory(kind, slug) {
    try { localStorage.setItem("savvy.lastCategory." + kind, slug); } catch (e) { /* non essenziale */ }
  }
  function lastUsedCategory(kind) {
    var cats = getCategories(kind);
    var saved = readLastCategory(kind);
    return cats.some(function (c) { return c.slug === saved; }) ? saved : cats[0].slug;
  }
  // Lo stesso modulo serve per inserire e per modificare: `editing` è il
  // movimento esistente ({ id, kind, data }) oppure assente per uno nuovo.
  function openAddTransactionSheet(kind, prefill, editing) {
    kind = kind || "expense";
    var isIncome = kind === "income";
    prefill = prefill || {};
    // La categoria precompilata vale solo se esiste per il tipo scelto
    // (cambiando Spesa ↔ Entrata le categorie sono diverse).
    var initialCat = prefill.category && getCategories(kind).some(function (c) { return c.slug === prefill.category; })
      ? prefill.category
      : lastUsedCategory(kind);
    var submitLabel = editing ? "Salva modifiche" : (isIncome ? "Aggiungi entrata" : "Aggiungi spesa");
    var html =
      '<form id="txForm" novalidate>' +
      '<h3>' + (editing ? "Modifica movimento" : "Nuovo movimento") + '</h3>' +
      '<div class="type-toggle" id="txTypeToggle">' +
        '<button type="button" class="type-toggle-btn' + (!isIncome ? " active" : "") + '" aria-pressed="' + !isIncome + '" data-kind="expense">Spesa</button>' +
        '<button type="button" class="type-toggle-btn' + (isIncome ? " active" : "") + '" aria-pressed="' + isIncome + '" data-kind="income">Entrata</button>' +
      '</div>' +
      '<div class="field amount-field"><label for="txAmount">Importo</label>' +
        '<input type="text" id="txAmount" inputmode="decimal" autocomplete="off" placeholder="0,00"></div>' +
      '<div class="field"><span class="field-label">Categoria</span>' + categoryGridHtml(initialCat, "addCatGrid", kind) + '</div>' +
      '<div class="field"><label for="txDate">Data</label><input type="date" id="txDate" value="' + todayISO() + '"></div>' +
      '<div class="field"><label for="txNote">Nota (opzionale)</label><input type="text" id="txNote" placeholder="' + (isIncome ? "Es. Bonifico stipendio" : "Es. Spesa al supermercato") + '" maxlength="120" enterkeyhint="done"></div>' +
      '<button type="submit" class="btn-primary">' + submitLabel + '</button>' +
      '</form>';
    openSheet(html);
    if (prefill.amount) document.getElementById("txAmount").value = prefill.amount;
    if (prefill.date) document.getElementById("txDate").value = prefill.date;
    if (prefill.note) document.getElementById("txNote").value = prefill.note;

    var selectedCat = initialCat;
    document.querySelectorAll("#txTypeToggle .type-toggle-btn").forEach(function (btn) {
      btn.addEventListener("click", function () {
        if (btn.dataset.kind === kind) return;
        openAddTransactionSheet(btn.dataset.kind, {
          amount: document.getElementById("txAmount").value,
          date: document.getElementById("txDate").value,
          note: document.getElementById("txNote").value,
          category: selectedCat
        }, editing);
      });
    });

    wireCategoryGrid("addCatGrid", function (slug) { selectedCat = slug; }, kind);
    document.getElementById("txForm").addEventListener("submit", function (e) {
      e.preventDefault();
      var amountVal = parseAmount(document.getElementById("txAmount").value);
      var dateVal = document.getElementById("txDate").value || todayISO();
      var noteVal = document.getElementById("txNote").value.trim();
      if (!amountVal || amountVal <= 0) { showToast("Inserisci un importo valido."); return; }
      if (editing) {
        dbUpdateTransaction(editing, kind, {
          amount: Math.round(amountVal * 100) / 100,
          category: selectedCat,
          date: dateVal,
          note: noteVal,
          updatedAt: new Date().toISOString()
        });
        closeSheet();
        showToast("Movimento aggiornato");
        return;
      }
      saveLastCategory(kind, selectedCat);
      var data = {
        amount: Math.round(amountVal * 100) / 100,
        category: selectedCat,
        date: dateVal,
        note: noteVal,
        recurringId: null,
        createdAt: new Date().toISOString()
      };
      if (isIncome) dbAddIncome(data); else dbAddExpense(data);
      closeSheet();
      showToast(isIncome ? "Entrata aggiunta" : "Spesa aggiunta");
    });
  }

  /* ============================= TRANSACTION DETAIL SHEET ============================= */
  function openEditTransaction(tx, kind) {
    // Dati salvati del movimento, senza i campi aggiunti lato client.
    var data = Object.assign({}, tx);
    delete data.id; delete data._kind;
    openAddTransactionSheet(kind, {
      amount: formatAmountInput(tx.amount),
      date: tx.date,
      note: tx.note || "",
      category: tx.category
    }, { id: tx.id, kind: kind, data: data });
  }
  function openTransactionDetail(tx, kind) {
    kind = kind || "expense";
    var isIncome = kind === "income";
    var cat = catByslug(tx.category);
    var html =
      '<h3 style="text-align:center">Dettaglio ' + (isIncome ? "entrata" : "spesa") + '</h3>' +
      '<div class="detail-amount' + (isIncome ? " income" : "") + '">' + (isIncome ? "+" : "") + formatMoney(tx.amount) + '</div>' +
      '<div class="detail-cat"><span class="cat-dot" style="display:inline-block;background:' + safeColor(cat.color) + ';margin-right:6px;vertical-align:middle"></span>' + escapeHtml(cat.name) + '</div>' +
      '<div class="detail-row"><span>Data</span><span>' + formatDayHeading(tx.date) + '</span></div>' +
      (tx.note ? '<div class="detail-row"><span>Nota</span><span>' + escapeHtml(tx.note) + '</span></div>' : '') +
      (tx.recurringId ? '<div class="detail-row"><span>Origine</span><span>' + (isIncome ? "Entrata ricorrente" : "Spesa ricorrente") + '</span></div>' : '') +
      '<div style="margin-top:18px; display:flex; flex-direction:column; gap:10px">' +
      '<button type="button" class="btn-primary" id="editTxBtn" style="margin-top:0">Modifica</button>' +
      '<button type="button" class="btn-danger" id="deleteTxBtn">Elimina ' + (isIncome ? "entrata" : "spesa") + '</button>' +
      '<button type="button" class="btn-ghost" id="cancelDetailBtn">Chiudi</button>' +
      '</div>';
    openSheet(html);
    document.getElementById("cancelDetailBtn").addEventListener("click", closeSheet);
    document.getElementById("editTxBtn").addEventListener("click", function () { openEditTransaction(tx, kind); });
    wireConfirmButton(document.getElementById("deleteTxBtn"), function () {
      if (isIncome) dbDeleteIncome(tx.id); else dbDeleteExpense(tx.id);
      closeSheet();
      showToast(isIncome ? "Entrata eliminata" : "Spesa eliminata");
    });
  }

  /* ============================= HOME VIEW ============================= */
  function recentTransactions(monthExpenses, monthIncomes, n) {
    var all = monthExpenses.map(function (e) { return Object.assign({ _kind: "expense" }, e); })
      .concat(monthIncomes.map(function (e) { return Object.assign({ _kind: "income" }, e); }));
    all.sort(function (a, b) {
      if (a.date !== b.date) return a.date < b.date ? 1 : -1;
      return (a.createdAt || "") < (b.createdAt || "") ? 1 : -1;
    });
    return all.slice(0, n);
  }
  function renderHome() {
    var el = document.getElementById("view-home");
    var monthExpenses = expensesForMonth(state.currentMonth);
    var monthIncomes = incomesForMonth(state.currentMonth);
    var expenseTotal = totalOf(monthExpenses);
    var incomeTotal = totalOf(monthIncomes);
    var net = incomeTotal - expenseTotal;
    var bySlug = sumByCategory(monthExpenses);
    // Il confronto col budget considera solo le categorie che ne hanno uno:
    // sommare anche le spese delle categorie senza limite falserebbe l'esito.
    var expenseCats = getCategories("expense");
    var budgeted = expenseCats.filter(function (c) { return (state.budgets[c.slug] || 0) > 0; });
    var totalBudget = budgeted.reduce(function (s, c) { return s + state.budgets[c.slug]; }, 0);
    var budgetedSpent = budgeted.reduce(function (s, c) { return s + (bySlug[c.slug] || 0); }, 0);
    var hasBudget = budgeted.length > 0;
    var pct = hasBudget ? budgetedSpent / totalBudget : 0;
    var status = statusForPct(pct);
    var remaining = totalBudget - budgetedSpent;

    var pendingRecurring = getPendingRecurring();
    // Sugli schermi larghi i blocchi della Home si dispongono in griglia.
    var wide = isWide();

    var html = (wide ? '<div class="home-grid"><div class="home-block home-hero">' : '') + '<div class="card">' +
      '<div class="hero-label">Saldo a ' + formatMonthLabel(state.currentMonth) + '</div>' +
      '<div class="hero-amount num ' + signClass(net) + '">' + (net < 0 ? "−" : "") + formatMoney(Math.abs(net)) + '</div>' +
      '<div class="hero-split">' +
        '<span class="hero-split-item income"><span class="hero-split-dot"></span>Entrate <b class="num">' + formatMoney(incomeTotal) + '</b></span>' +
        '<span class="hero-split-item expense"><span class="hero-split-dot"></span>Uscite <b class="num">' + formatMoney(expenseTotal) + '</b></span>' +
      '</div>';
    if (hasBudget) {
      html += '<div class="meter-track"><div class="meter-fill ' + status + '" style="width:' + Math.min(100, pct * 100) + '%"></div></div>' +
        '<div class="status-row ' + status + '">' + statusIcon(status) + '<span>' + statusLabel(status) + ' — ' +
          (remaining >= 0
            ? formatMoney(remaining) + ' rimanenti su ' + formatMoney(totalBudget)
            : formatMoney(-remaining) + ' oltre il budget di ' + formatMoney(totalBudget)) +
        '</span></div>';
      if (budgeted.length < expenseCats.length) {
        html += '<div class="hero-sub">Calcolato ' + (budgeted.length === 1 ? "sull'unica categoria" : "sulle " + budgeted.length + " categorie") + ' con un budget.</div>';
      }
    } else {
      html += '<div class="hero-sub">Nessun budget impostato.</div>' +
        '<button class="link-btn" id="goSetBudget" style="margin-top:6px">Imposta un budget →</button>';
    }
    html += '</div>';

    if (pendingRecurring.length) {
      html += '<div class="banner-cta"><p><strong>' + pendingRecurring.length + '</strong> ' + (pendingRecurring.length === 1 ? "movimento ricorrente" : "movimenti ricorrenti") + ' da aggiungere.</p>' +
        '<button id="goRecurringBanner">Gestisci</button></div>';
    }
    if (wide) html += '</div>'; // chiude .home-hero

    var allTopCats = expenseCats.map(function (c) { return { cat: c, amount: bySlug[c.slug] || 0 }; })
      .filter(function (x) { return x.amount > 0; })
      .sort(function (a, b) { return b.amount - a.amount; });
    var topCats = allTopCats.slice(0, 3);
    if (wide) {
      html += '<div class="home-block home-cats"><div class="section-title">Categorie principali</div>' +
        categoryBarsHtml(allTopCats.slice(0, 5), expenseTotal, "Nessuna spesa registrata questo mese.") + '</div>';
    } else if (topCats.length) {
      html += '<div class="section-title">Categorie principali</div><div class="card">' +
        topCats.map(function (x) {
          return '<div class="mini-cat-row"><span class="cat-dot" style="background:' + safeColor(x.cat.color) + '"></span>' +
            '<span class="mini-cat-name">' + escapeHtml(x.cat.name) + '</span><span class="mini-cat-amount num">' + formatMoney(x.amount) + '</span></div>';
        }).join("") + '</div>';
    }

    var recentCount = wide ? 8 : 5;
    var recent = recentTransactions(monthExpenses, monthIncomes, recentCount);
    var totalCount = monthExpenses.length + monthIncomes.length;
    if (wide) html += '<div class="home-block home-recent">';
    html += '<div class="section-title" style="display:flex;justify-content:space-between;align-items:center">' +
      '<span>Movimenti recenti</span>' + (totalCount > recentCount ? '<button class="link-btn" id="seeAllBtn" style="margin:0">Vedi tutti</button>' : '') + '</div>';
    if (recent.length) {
      html += '<div class="card">' + recent.map(function (e) { return txRowHtml(e); }).join("") + '</div>';
    } else {
      html += emptyStateHtml("Nessun movimento registrato questo mese.", "Aggiungi il primo movimento", "emptyAddBtn");
    }
    if (wide) {
      html += '</div>' + upcomingRecurringHtml() + '</div>'; // chiude .home-recent e .home-grid
    }

    el.innerHTML = html;

    var goSetBudget = document.getElementById("goSetBudget");
    if (goSetBudget) goSetBudget.addEventListener("click", function () { setView("budget"); });
    var goRecurringBanner = document.getElementById("goRecurringBanner");
    if (goRecurringBanner) goRecurringBanner.addEventListener("click", function () { setView("recurring"); });
    var seeAllBtn = document.getElementById("seeAllBtn");
    if (seeAllBtn) seeAllBtn.addEventListener("click", function () { setView("list"); });
    var goRecurringBtn = document.getElementById("goRecurringBtn");
    if (goRecurringBtn) goRecurringBtn.addEventListener("click", function () { setView("recurring"); });
    var emptyAddBtn = document.getElementById("emptyAddBtn");
    if (emptyAddBtn) emptyAddBtn.addEventListener("click", function () { openAddTransactionSheet("expense"); });
    wireTxRows(el);
  }

  function txRowHtml(e, kind) {
    kind = e._kind || kind || "expense";
    var isIncome = kind === "income";
    var cat = catByslug(e.category);
    var color = safeColor(cat.color);
    return '<button type="button" class="tx-row" data-id="' + escapeHtml(e.id) + '" data-kind="' + kind + '">' +
      '<span class="tx-icon" aria-hidden="true" style="background:' + color + ';color:' + readableTextOn(color) + '">' + escapeHtml(catInitial(e.category)) + '</span>' +
      '<span class="tx-main"><span class="tx-title">' + escapeHtml(e.note || cat.name) + '</span>' +
      '<span class="tx-sub">' + escapeHtml(cat.name) + ' · ' + formatShortDate(e.date) + '</span></span>' +
      '<span class="tx-amount num' + (isIncome ? " income" : "") + '">' + (isIncome ? "+" : "") + formatMoney(e.amount) + '</span></button>';
  }
  function wireTxRows(container) {
    container.querySelectorAll(".tx-row").forEach(function (row) {
      row.addEventListener("click", function () {
        var kind = row.dataset.kind || "expense";
        var list = kind === "income" ? state.incomes : state.expenses;
        var e = list.find(function (x) { return x.id === row.dataset.id; });
        if (e) openTransactionDetail(e, kind);
      });
    });
  }
  function emptyStateHtml(message, ctaLabel, ctaId) {
    return '<div class="empty-state">' +
      '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="3" y="7" width="18" height="13" rx="2"/><path d="M3 10h18M8 4h8"/></svg>' +
      '<p>' + message + '</p>' +
      (ctaLabel ? '<button id="' + ctaId + '">' + ctaLabel + '</button>' : '') +
      '</div>';
  }

  /* ============================= LIST VIEW ============================= */
  function renderList() {
    var el = document.getElementById("view-list");
    if (isWide()) { renderTransactionsTable(el); return; }
    var kind = state.listType;
    var isIncome = kind === "income";
    var monthList = isIncome ? incomesForMonth(state.currentMonth) : expensesForMonth(state.currentMonth);
    var filtered = state.listFilter === "all" ? monthList : monthList.filter(function (e) { return e.category === state.listFilter; });

    var toggle = '<div class="type-toggle" id="listTypeToggle">' +
      '<button type="button" class="type-toggle-btn' + (!isIncome ? " active" : "") + '" aria-pressed="' + !isIncome + '" data-kind="expense">Uscite</button>' +
      '<button type="button" class="type-toggle-btn' + (isIncome ? " active" : "") + '" aria-pressed="' + isIncome + '" data-kind="income">Entrate</button>' +
      '</div>';

    function chipHtml(slug, label, color) {
      var active = state.listFilter === slug;
      return '<button type="button" class="chip' + (active ? " active" : "") + '" aria-pressed="' + active + '" data-slug="' + escapeHtml(slug) + '">' +
        (color ? '<span class="cat-dot" style="background:' + safeColor(color) + '"></span>' : '') + escapeHtml(label) + '</button>';
    }
    var chips = '<div class="chip-row" id="listChips" role="group" aria-label="Filtra per categoria">' +
      chipHtml("all", "Tutte", null) +
      getCategories(kind).map(function (c) { return chipHtml(c.slug, c.name, c.color); }).join("") +
      '</div>';

    var body;
    if (!filtered.length) {
      body = emptyStateHtml("Nessuna " + (isIncome ? "entrata" : "spesa") + " da mostrare per questo filtro.", "Aggiungi " + (isIncome ? "un'entrata" : "una spesa"), "listEmptyAddBtn");
    } else {
      var byDay = {};
      var order = [];
      filtered.forEach(function (e) {
        if (!byDay[e.date]) { byDay[e.date] = []; order.push(e.date); }
        byDay[e.date].push(e);
      });
      order.sort().reverse();
      // Nello stesso giorno: prima i più recenti, come in Home.
      order.forEach(function (day) {
        byDay[day].sort(function (a, b) { return (a.createdAt || "") < (b.createdAt || "") ? 1 : -1; });
      });
      body = order.map(function (day) {
        return '<div class="day-heading">' + formatDayHeading(day) + '</div><div class="card">' +
          byDay[day].map(function (e) { return txRowHtml(e, kind); }).join("") + '</div>';
      }).join("");
    }

    el.innerHTML = toggle + chips + body;
    // Il re-render sostituisce i pulsanti: si rimette il focus su quello
    // appena premuto, altrimenti chi usa tastiera o screen reader lo perde.
    el.querySelectorAll("#listTypeToggle .type-toggle-btn").forEach(function (btn) {
      btn.addEventListener("click", function () {
        state.listType = btn.dataset.kind;
        state.listFilter = "all";
        renderList();
        el.querySelector('#listTypeToggle [data-kind="' + state.listType + '"]').focus({ preventScroll: true });
      });
    });
    el.querySelectorAll("#listChips .chip").forEach(function (chip) {
      chip.addEventListener("click", function () {
        var slug = chip.dataset.slug;
        state.listFilter = slug;
        renderList();
        var again = el.querySelector('#listChips [data-slug="' + CSS.escape(slug) + '"]');
        if (again) again.focus({ preventScroll: true });
      });
    });
    var listEmptyAddBtn = document.getElementById("listEmptyAddBtn");
    if (listEmptyAddBtn) listEmptyAddBtn.addEventListener("click", function () { openAddTransactionSheet(kind); });
    wireTxRows(el);
  }

  /* ============================= TRANSACTIONS TABLE (schermi larghi) ============================= */
  // Da tablet in su "Movimenti" è una tabella con ricerca, filtri e
  // ordinamento. Spese ed entrate stanno insieme (filtrabili per tipo).
  // La barra dei filtri si costruisce una volta sola: i re-render dovuti ai
  // dati in tempo reale aggiornano solo i risultati, così non si perde il
  // focus mentre si scrive.
  var TBL_PERIODS = [
    { id: "month", label: "Mese selezionato", months: 1 },
    { id: "3m",    label: "Ultimi 3 mesi",    months: 3 },
    { id: "12m",   label: "Ultimi 12 mesi",   months: 12 },
    { id: "all",   label: "Tutto lo storico", months: 0 }
  ];
  var TBL_PAGE = 100;
  var tblSearchTimer = null;
  var TBL_DEFAULTS = { type: "all", q: "", cat: "all", min: "", max: "", period: "month" };
  var ICON_EDIT = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>';
  var ICON_TRASH = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14M10 11v5M14 11v5"/></svg>';

  function normalizeText(s) {
    return String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
  }
  function tblFiltersActive() {
    var t = state.tbl;
    return Object.keys(TBL_DEFAULTS).some(function (k) { return t[k] !== TBL_DEFAULTS[k]; });
  }

  // Movimenti che passano i filtri, già ordinati come nella tabella.
  function tableRows() {
    var t = state.tbl;
    var period = TBL_PERIODS.filter(function (p) { return p.id === t.period; })[0] || TBL_PERIODS[0];
    var from = period.months ? addMonths(state.currentMonth, -(period.months - 1)) : "";
    var min = t.min === "" ? NaN : parseAmount(t.min);
    var max = t.max === "" ? NaN : parseAmount(t.max);
    var q = normalizeText(t.q.trim());
    var rows = [];
    function add(list, kind) {
      list.forEach(function (e) {
        if (typeof e.date !== "string") return;
        var m = e.date.slice(0, 7);
        if (period.months && (m < from || m > state.currentMonth)) return;
        var amount = Number(e.amount) || 0;
        if (!isNaN(min) && amount < min) return;
        if (!isNaN(max) && amount > max) return;
        if (t.cat !== "all" && e.category !== t.cat) return;
        if (q && normalizeText((e.note || "") + " " + catByslug(e.category).name).indexOf(q) === -1) return;
        rows.push(Object.assign({ _kind: kind }, e));
      });
    }
    if (t.type !== "income") add(state.expenses, "expense");
    if (t.type !== "expense") add(state.incomes, "income");

    var dir = t.dir === "asc" ? 1 : -1;
    function signed(e) { return (e._kind === "income" ? 1 : -1) * (Number(e.amount) || 0); }
    function label(e) { return e.note || catByslug(e.category).name; }
    rows.sort(function (a, b) {
      var r;
      if (t.sort === "amount") r = signed(a) - signed(b);
      else if (t.sort === "category") r = catByslug(a.category).name.localeCompare(catByslug(b.category).name, "it");
      else if (t.sort === "note") r = label(a).localeCompare(label(b), "it");
      else r = a.date < b.date ? -1 : a.date > b.date ? 1 : 0;
      if (r === 0) { var ca = a.createdAt || "", cb = b.createdAt || ""; r = ca < cb ? -1 : ca > cb ? 1 : 0; }
      return r * dir;
    });
    return rows;
  }

  function tblCatOptionsHtml() {
    var t = state.tbl;
    function opts(kind) {
      return getCategories(kind).map(function (c) {
        return '<option value="' + escapeHtml(c.slug) + '">' + escapeHtml(c.name) + '</option>';
      }).join("");
    }
    var html = '<option value="all">Tutte le categorie</option>';
    if (t.type === "expense") return html + opts("expense");
    if (t.type === "income") return html + opts("income");
    return html + '<optgroup label="Uscite">' + opts("expense") + '</optgroup><optgroup label="Entrate">' + opts("income") + '</optgroup>';
  }

  function renderTransactionsTable(el) {
    if (!el.querySelector(".tx-toolbar")) buildTransactionsTable(el);
    syncTableToolbar(el);
    updateTable(el);
  }

  function buildTransactionsTable(el) {
    var t = state.tbl;
    var typeBtn = function (kind, label) {
      return '<button type="button" class="type-toggle-btn" data-kind="' + kind + '">' + label + '</button>';
    };
    el.innerHTML =
      '<div class="tx-toolbar">' +
        '<div class="type-toggle" id="tblType" role="group" aria-label="Tipo di movimento">' +
          typeBtn("all", "Tutti") + typeBtn("expense", "Uscite") + typeBtn("income", "Entrate") + '</div>' +
        '<label class="tx-search"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>' +
          '<input type="search" id="tblSearch" placeholder="Cerca per nota o categoria" autocomplete="off" aria-label="Cerca movimenti"></label>' +
        '<button type="button" class="btn-tool" id="tblImport">Importa CSV</button>' +
        '<button type="button" class="btn-tool" id="tblExport">Esporta CSV</button>' +
        '<div class="tx-filters">' +
        '<select class="tx-select" id="tblCat" aria-label="Categoria"></select>' +
        '<select class="tx-select" id="tblPeriod" aria-label="Periodo">' +
          TBL_PERIODS.map(function (p) { return '<option value="' + p.id + '">' + p.label + '</option>'; }).join("") + '</select>' +
        '<div class="tx-range" role="group" aria-label="Intervallo di importo">' +
          '<input type="text" inputmode="decimal" id="tblMin" placeholder="Da €" autocomplete="off" aria-label="Importo minimo">' +
          '<span aria-hidden="true">–</span>' +
          '<input type="text" inputmode="decimal" id="tblMax" placeholder="A €" autocomplete="off" aria-label="Importo massimo"></div>' +
        '<button type="button" class="link-btn" id="tblReset" hidden>Azzera filtri</button>' +
        '</div>' +
      '</div>' +
      '<div class="tx-summary" id="tblSummary" aria-live="polite"></div>' +
      '<div id="tblResults"></div>';

    function refresh() { t.limit = TBL_PAGE; updateTable(el); }
    function debounced(fn) { clearTimeout(tblSearchTimer); tblSearchTimer = setTimeout(fn, 140); }

    el.querySelectorAll("#tblType .type-toggle-btn").forEach(function (btn) {
      btn.addEventListener("click", function () {
        t.type = btn.dataset.kind;
        // Una categoria di un altro tipo non avrebbe risultati.
        if (t.cat !== "all" && t.type !== "all" && getCategories(t.type).every(function (c) { return c.slug !== t.cat; })) t.cat = "all";
        syncTableToolbar(el);
        refresh();
      });
    });
    el.querySelector("#tblSearch").addEventListener("input", function (e) {
      var v = e.target.value;
      debounced(function () { t.q = v; refresh(); });
    });
    el.querySelector("#tblCat").addEventListener("change", function (e) { t.cat = e.target.value; refresh(); });
    el.querySelector("#tblPeriod").addEventListener("change", function (e) {
      t.period = e.target.value;
      // I movimenti si scaricano da una certa data in poi: per periodi più
      // lunghi di quelli già caricati la finestra va allargata.
      if (t.period === "all") {
        if (loadedFromMonth !== ALL_HISTORY_FROM) subscribeTransactions(ALL_HISTORY_FROM);
      } else {
        ensureLoadedFrom(state.currentMonth);
      }
      refresh();
    });
    ["tblMin", "tblMax"].forEach(function (id) {
      el.querySelector("#" + id).addEventListener("input", function (e) {
        var v = e.target.value;
        debounced(function () { t[id === "tblMin" ? "min" : "max"] = v; refresh(); });
      });
    });
    el.querySelector("#tblReset").addEventListener("click", function () {
      Object.assign(t, TBL_DEFAULTS);
      syncTableToolbar(el);
      refresh();
    });
    el.querySelector("#tblImport").addEventListener("click", openImportPicker);
    el.querySelector("#tblExport").addEventListener("click", function () {
      var rows = tableRows();
      if (!rows.length) { showToast("Nessun movimento da esportare."); return; }
      exportTransactionsCsv(rows);
    });

    el.querySelector("#tblResults").addEventListener("click", function (e) {
      var sortBtn = e.target.closest("[data-sort]");
      if (sortBtn) {
        var key = sortBtn.dataset.sort;
        if (t.sort === key) t.dir = t.dir === "asc" ? "desc" : "asc";
        else { t.sort = key; t.dir = (key === "date" || key === "amount") ? "desc" : "asc"; }
        updateTable(el);
        var again = el.querySelector('#tblResults [data-sort="' + key + '"]');
        if (again) again.focus({ preventScroll: true });
        return;
      }
      if (e.target.closest("[data-more]")) { t.limit += TBL_PAGE; updateTable(el); return; }

      var tr = e.target.closest("tr[data-id]");
      if (!tr) return;
      var kind = tr.dataset.kind;
      var tx = (kind === "income" ? state.incomes : state.expenses).filter(function (x) { return x.id === tr.dataset.id; })[0];
      if (!tx) return;
      var act = e.target.closest("[data-act]");
      var what = act && act.dataset.act;
      if (what === "edit") { openEditTransaction(tx, kind); return; }
      if (what === "del") {
        // Come nei fogli: il primo clic arma, il secondo conferma.
        if (act.dataset.armed === "1") {
          if (kind === "income") dbDeleteIncome(tx.id); else dbDeleteExpense(tx.id);
          showToast(kind === "income" ? "Entrata eliminata" : "Spesa eliminata");
          return;
        }
        act.dataset.armed = "1";
        act.classList.add("armed");
        act.setAttribute("aria-label", "Conferma l'eliminazione");
        setTimeout(function () {
          if (!document.body.contains(act)) return;
          act.dataset.armed = "";
          act.classList.remove("armed");
          act.setAttribute("aria-label", "Elimina");
        }, 3000);
        return;
      }
      openTransactionDetail(tx, kind);
    });
  }

  // Porta i controlli della barra allo stato corrente (valori, tipo attivo,
  // elenco categorie), senza toccare quello che l'utente sta scrivendo.
  function syncTableToolbar(el) {
    var t = state.tbl;
    el.querySelectorAll("#tblType .type-toggle-btn").forEach(function (btn) {
      var active = btn.dataset.kind === t.type;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-pressed", active);
    });
    var catSel = el.querySelector("#tblCat");
    var opts = tblCatOptionsHtml();
    if (catSel.dataset.sig !== opts) { catSel.innerHTML = opts; catSel.dataset.sig = opts; }
    catSel.value = t.cat;
    el.querySelector("#tblPeriod").value = t.period;
    [["tblSearch", t.q], ["tblMin", t.min], ["tblMax", t.max]].forEach(function (p) {
      var input = el.querySelector("#" + p[0]);
      if (document.activeElement !== input) input.value = p[1];
    });
  }

  function tableRowHtml(e) {
    var isIncome = e._kind === "income";
    var cat = catByslug(e.category);
    var title = escapeHtml(e.note || cat.name);
    return '<tr data-id="' + escapeHtml(e.id) + '" data-kind="' + e._kind + '">' +
      '<td class="col-date">' + formatShortDate(e.date) + '</td>' +
      '<td class="col-note"><button type="button" class="tx-link" data-act="open">' + title + '</button>' +
        '<span class="tx-sub tbl-cat-sub">' + escapeHtml(cat.name) + '</span></td>' +
      '<td class="col-cat"><span class="cat-dot" style="background:' + safeColor(cat.color) + '"></span>' + escapeHtml(cat.name) +
        (e.recurringId ? '<span class="tx-badge">ricorrente</span>' : '') + '</td>' +
      '<td class="col-amount num' + (isIncome ? " income" : "") + '">' + (isIncome ? "+" : "−") + formatMoney(e.amount) + '</td>' +
      '<td class="col-actions">' +
        '<button type="button" class="icon-btn" data-act="edit" aria-label="Modifica" title="Modifica">' + ICON_EDIT + '</button>' +
        '<button type="button" class="icon-btn danger" data-act="del" aria-label="Elimina" title="Elimina">' + ICON_TRASH + '<span class="armed-label">Conferma</span></button>' +
      '</td></tr>';
  }

  function updateTable(el) {
    var t = state.tbl;
    var summaryEl = el.querySelector("#tblSummary");
    var resultsEl = el.querySelector("#tblResults");
    if (!summaryEl || !resultsEl) return;
    var rows = tableRows();
    var income = 0, expense = 0;
    rows.forEach(function (e) {
      if (e._kind === "income") income += Number(e.amount) || 0; else expense += Number(e.amount) || 0;
    });
    var net = income - expense;
    summaryEl.innerHTML =
      '<span><b>' + rows.length + '</b> ' + (rows.length === 1 ? "movimento" : "movimenti") + '</span>' +
      '<span>Entrate <b class="num income">' + formatMoney(income) + '</b></span>' +
      '<span>Uscite <b class="num">' + formatMoney(expense) + '</b></span>' +
      '<span>Saldo <b class="num ' + signClass(net) + '">' + (net < 0 ? "−" : "") + formatMoney(Math.abs(net)) + '</b></span>';
    el.querySelector("#tblReset").hidden = !tblFiltersActive();

    if (!rows.length) {
      resultsEl.innerHTML = '<div class="card">' + emptyStateHtml(
        state.expenses.length + state.incomes.length ? "Nessun movimento corrisponde ai filtri." : "Nessun movimento registrato in questo periodo.",
        null, null) + '</div>';
      return;
    }
    function th(key, label, cls) {
      var active = t.sort === key;
      return '<th class="' + cls + '" aria-sort="' + (active ? (t.dir === "asc" ? "ascending" : "descending") : "none") + '">' +
        '<button type="button" class="th-btn' + (active ? " active " + t.dir : "") + '" data-sort="' + key + '">' + label + '</button></th>';
    }
    var shown = rows.slice(0, t.limit);
    resultsEl.innerHTML = '<div class="card table-card"><table class="tx-table">' +
      '<thead><tr>' + th("date", "Data", "col-date") + th("note", "Descrizione", "col-note") + th("category", "Categoria", "col-cat") +
      th("amount", "Importo", "col-amount") + '<th class="col-actions"><span class="sr-only">Azioni</span></th></tr></thead>' +
      '<tbody>' + shown.map(tableRowHtml).join("") + '</tbody></table></div>' +
      (rows.length > shown.length
        ? '<button type="button" class="btn-ghost table-more" data-more>Mostra altri ' + Math.min(TBL_PAGE, rows.length - shown.length) + ' di ' + (rows.length - shown.length) + ' restanti</button>'
        : "");
  }

  /* ============================= STATS VIEW ============================= */
  function categoryBarRowsHtml(rows, total) {
    var max = rows[0].amount;
    return rows.map(function (x) {
      var pct = max ? (x.amount / max * 100) : 0;
      var share = total ? (x.amount / total * 100) : 0;
      return '<div class="bar-chart-row">' +
        '<div class="bar-chart-head"><span>' + escapeHtml(x.cat.name) + '</span><span class="num">' + formatMoney(x.amount) + '<span class="pct">' + share.toFixed(0) + '%</span></span></div>' +
        '<div class="bar-track"><div class="bar-fill" style="width:' + pct + '%;background:' + safeColor(x.cat.color) + '"></div></div>' +
        '</div>';
    }).join("");
  }
  function categoryBarsHtml(rows, total, emptyMessage) {
    if (!rows.length) return emptyStateHtml(emptyMessage, null, null);
    return '<div class="card">' + categoryBarRowsHtml(rows, total) + '</div>';
  }
  // Nel mese in corso si divide per i giorni trascorsi, non per quelli
  // totali; per i mesi futuri la media non ha senso (0 giorni).
  function daysElapsedIn(ym) {
    var thisMonth = monthKeyFromDate(new Date());
    return ym < thisMonth
      ? daysInMonth(parseInt(ym.slice(0, 4), 10), parseInt(ym.slice(5, 7), 10))
      : ym === thisMonth ? new Date().getDate() : 0;
  }
  function renderStats() {
    var el = document.getElementById("view-stats");
    if (isWide()) { renderStatsWide(el); return; }
    var monthExpenses = expensesForMonth(state.currentMonth);
    var monthIncomes = incomesForMonth(state.currentMonth);
    var expenseTotal = totalOf(monthExpenses);
    var incomeTotal = totalOf(monthIncomes);
    var net = incomeTotal - expenseTotal;

    var bySlugExpense = sumByCategory(monthExpenses);
    var bySlugIncome = sumByCategory(monthIncomes);
    var expenseRows = getCategories("expense").map(function (c) { return { cat: c, amount: bySlugExpense[c.slug] || 0 }; })
      .filter(function (x) { return x.amount > 0; }).sort(function (a, b) { return b.amount - a.amount; });
    var incomeRows = getCategories("income").map(function (c) { return { cat: c, amount: bySlugIncome[c.slug] || 0 }; })
      .filter(function (x) { return x.amount > 0; }).sort(function (a, b) { return b.amount - a.amount; });

    var daysElapsed = daysElapsedIn(state.currentMonth);
    var avgPerDayLabel = daysElapsed ? formatMoney(expenseTotal / daysElapsed) : "—";

    var html = '<div class="stat-tiles">' +
      '<div class="stat-tile"><div class="stat-tile-label">Entrate mese</div><div class="stat-tile-value num">' + formatMoney(incomeTotal) + '</div></div>' +
      '<div class="stat-tile"><div class="stat-tile-label">Uscite mese</div><div class="stat-tile-value num">' + formatMoney(expenseTotal) + '</div></div>' +
      '<div class="stat-tile"><div class="stat-tile-label">Saldo mese</div><div class="stat-tile-value num ' + signClass(net) + '">' + (net < 0 ? "−" : "") + formatMoney(Math.abs(net)) + '</div></div>' +
      '<div class="stat-tile"><div class="stat-tile-label">Media/giorno (uscite)</div><div class="stat-tile-value num">' + avgPerDayLabel + '</div></div>' +
      '</div>';

    html += '<div class="section-title">Uscite per categoria</div>';
    html += categoryBarsHtml(expenseRows, expenseTotal, "Nessuna spesa in questo mese: niente da mostrare ancora.");

    html += '<div class="section-title">Entrate per categoria</div>';
    html += categoryBarsHtml(incomeRows, incomeTotal, "Nessuna entrata in questo mese: niente da mostrare ancora.");

    html += '<div class="section-title">Andamento ultimi 6 mesi</div><div class="card trend-wrap" id="trendCard" style="position:relative"></div>';

    el.innerHTML = html;
    renderTrendChart(document.getElementById("trendCard"));
  }

  function renderTrendChart(container) {
    var months = [];
    for (var i = 5; i >= 0; i--) months.push(addMonths(state.currentMonth, -i));
    var expenseTotals = months.map(function (m) { return totalOf(expensesForMonth(m)); });
    var incomeTotals = months.map(function (m) { return totalOf(incomesForMonth(m)); });
    var max = Math.max.apply(null, expenseTotals.concat(incomeTotals).concat([1])) * 1.15;

    var W = 300, H = 130, padL = 4, padR = 4, padT = 12, padB = 22;
    var innerW = W - padL - padR, innerH = H - padT - padB;
    var stepX = innerW / (months.length - 1);
    function xAt(i) { return padL + i * stepX; }
    function yAt(v) { return padT + innerH - (v / max) * innerH; }

    // Ogni punto ha un cerchio visibile piccolo e uno trasparente più grande
    // che riceve il tocco: i soli marker (r 3.5) erano quasi impossibili da colpire.
    function buildSeries(totals, seriesKey, color) {
      var points = totals.map(function (v, i) { return [xAt(i), yAt(v)]; });
      var linePath = points.map(function (p, i) { return (i === 0 ? "M" : "L") + p[0].toFixed(1) + "," + p[1].toFixed(1); }).join(" ");
      var markers = points.map(function (p, i) {
        var isLast = i === points.length - 1;
        var r = isLast ? 5 : 3.5;
        return '<circle cx="' + p[0].toFixed(1) + '" cy="' + p[1].toFixed(1) + '" r="' + r + '" fill="' + (isLast ? color : "var(--surface)") + '" stroke="' + color + '" stroke-width="2" pointer-events="none"/>';
      }).join("");
      var hits = points.map(function (p, i) {
        return '<circle class="trend-pt" data-i="' + i + '" data-series="' + seriesKey + '" cx="' + p[0].toFixed(1) + '" cy="' + p[1].toFixed(1) + '" r="12" fill="transparent" style="cursor:pointer"/>';
      }).join("");
      return { linePath: linePath, markers: markers, hits: hits };
    }

    var expenseSeries = buildSeries(expenseTotals, "expense", "var(--critical)");
    var incomeSeries = buildSeries(incomeTotals, "income", "var(--good)");

    // Linee guida con il relativo valore, così l'ordine di grandezza si
    // legge senza dover toccare i punti. Omesse se non ci sono dati.
    var hasData = expenseTotals.concat(incomeTotals).some(function (v) { return v > 0; });
    var gridLines = [0.33, 0.66, 1].map(function (f) {
      var y = padT + innerH * (1 - f);
      return '<line x1="' + padL + '" y1="' + y.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + y.toFixed(1) + '" stroke="var(--gridline)" stroke-width="1"/>' +
        (hasData ? '<text x="' + (W - padR) + '" y="' + (y - 3).toFixed(1) + '" font-size="8.5" fill="var(--ink-muted)" text-anchor="end" font-family="var(--font-body)">' + compactMoney(max * f) + '</text>' : '');
    }).join("");

    var labels = months.map(function (m, i) {
      var d = new Date(parseInt(m.slice(0, 4), 10), parseInt(m.slice(5, 7), 10) - 1, 1);
      var lbl = d.toLocaleDateString("it-IT", { month: "short" }).replace(".", "");
      return '<text x="' + xAt(i).toFixed(1) + '" y="' + (H - 4) + '" font-size="9.5" fill="var(--ink-muted)" text-anchor="middle" font-family="var(--font-body)">' + lbl + '</text>';
    }).join("");

    // Per gli screen reader il grafico è un'immagine con i valori nel testo alternativo.
    var summary = "Andamento entrate e uscite negli ultimi sei mesi. " + months.map(function (m, i) {
      return formatMonthLabel(m) + ": uscite " + formatMoney(expenseTotals[i]) + ", entrate " + formatMoney(incomeTotals[i]);
    }).join("; ");
    var svg = '<svg viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none" role="img" aria-label="' + escapeHtml(summary) + '">' +
      gridLines +
      '<path d="' + expenseSeries.linePath + '" fill="none" stroke="var(--critical)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>' +
      '<path d="' + incomeSeries.linePath + '" fill="none" stroke="var(--good)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>' +
      expenseSeries.markers + incomeSeries.markers +
      labels +
      expenseSeries.hits + incomeSeries.hits +
      '</svg>';

    container.innerHTML =
      '<div class="trend-legend"><span class="trend-legend-item"><span class="dot expense"></span>Uscite</span>' +
      '<span class="trend-legend-item"><span class="dot income"></span>Entrate</span></div>' + svg;

    var tooltip = null, tooltipTimer = null;
    container.querySelectorAll(".trend-pt").forEach(function (pt) {
      pt.addEventListener("click", function () {
        if (tooltip) tooltip.remove();
        clearTimeout(tooltipTimer);
        var i = parseInt(pt.dataset.i, 10);
        var seriesKey = pt.dataset.series;
        var value = seriesKey === "income" ? incomeTotals[i] : expenseTotals[i];
        // Coordinate relative alla card (che contiene il tooltip), non
        // all'SVG: vanno sommati padding e altezza della legenda.
        var svgRect = container.querySelector("svg").getBoundingClientRect();
        var boxRect = container.getBoundingClientRect();
        var scaleX = svgRect.width / W;
        var scaleY = svgRect.height / H;
        var cx = svgRect.left - boxRect.left + parseFloat(pt.getAttribute("cx")) * scaleX;
        var cy = svgRect.top - boxRect.top + parseFloat(pt.getAttribute("cy")) * scaleY;
        tooltip = document.createElement("div");
        tooltip.className = "trend-tooltip";
        tooltip.style.left = cx + "px";
        tooltip.style.top = cy + "px";
        tooltip.textContent = (seriesKey === "income" ? "Entrate " : "Uscite ") + formatMonthLabel(months[i]).split(" ")[0].replace(/^\w/, function (c) { return c.toUpperCase(); }) + " · " + formatMoney(value);
        container.appendChild(tooltip);
        tooltipTimer = setTimeout(function () { if (tooltip) { tooltip.remove(); tooltip = null; } }, 2200);
      });
    });
  }

  /* ============================= STATS VIEW (schermi larghi) ============================= */
  function compactMoney(v) {
    return v >= 1000
      ? (v / 1000).toLocaleString("it-IT", { maximumFractionDigits: 1 }) + "k €"
      : Math.round(v).toLocaleString("it-IT") + " €";
  }
  function capitalize(s) { return s.charAt(0).toUpperCase() + s.slice(1); }
  function signedMoney(n) { return (n < 0 ? "−" : n > 0 ? "+" : "") + formatMoney(Math.abs(n)); }

  // Passo e massimo "tondi" per l'asse verticale (≈ `target` intervalli).
  function niceScale(maxVal, target) {
    var raw = maxVal / target;
    var p = Math.pow(10, Math.floor(Math.log10(raw)));
    var n = raw / p;
    var step = (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * p;
    return { step: step, max: step * Math.ceil(maxVal / step - 1e-9) };
  }

  // Tooltip dei grafici: ogni elemento con data-tip="Titolo|riga|riga" mostra
  // un fumetto al passaggio del mouse (o al tocco, per 2,5 secondi); con
  // data-gx sposta anche la linea guida verticale del grafico.
  function wireChartTips(box) {
    var tip = document.createElement("div");
    tip.className = "chart-tip";
    tip.hidden = true;
    box.appendChild(tip);
    var guide = box.querySelector(".chart-guide");
    var hideTimer = null;
    function hide() {
      tip.hidden = true;
      if (guide) guide.setAttribute("visibility", "hidden");
    }
    function show(e) {
      var target = e.target.closest ? e.target.closest("[data-tip]") : null;
      if (!target || !box.contains(target)) { hide(); return; }
      var lines = target.getAttribute("data-tip").split("|");
      tip.innerHTML = "<strong>" + escapeHtml(lines[0]) + "</strong>" +
        lines.slice(1).map(function (l) { return "<span>" + escapeHtml(l) + "</span>"; }).join("");
      tip.hidden = false;
      var b = box.getBoundingClientRect();
      var x = e.clientX - b.left, y = e.clientY - b.top;
      var w = tip.offsetWidth, h = tip.offsetHeight;
      tip.style.left = Math.max(4, Math.min(x - w / 2, b.width - w - 4)) + "px";
      tip.style.top = (y - h - 14 < 0 ? y + 18 : y - h - 14) + "px";
      if (guide) {
        var gx = target.getAttribute("data-gx");
        if (gx !== null) {
          guide.setAttribute("x1", gx); guide.setAttribute("x2", gx);
          guide.setAttribute("visibility", "visible");
        } else {
          guide.setAttribute("visibility", "hidden");
        }
      }
      clearTimeout(hideTimer);
      if (e.pointerType && e.pointerType !== "mouse") hideTimer = setTimeout(hide, 2500);
    }
    box.addEventListener("pointermove", show);
    box.addEventListener("pointerdown", show);
    box.addEventListener("pointerleave", function (e) { if (e.pointerType === "mouse") hide(); });
  }

  // Entrate e uscite affiancate per i 12 mesi che finiscono in `anchor`.
  function renderMonthlyBars(box, anchor) {
    var months = [];
    for (var i = 11; i >= 0; i--) months.push(addMonths(anchor, -i));
    var inc = months.map(function (m) { return totalOf(incomesForMonth(m)); });
    var exp = months.map(function (m) { return totalOf(expensesForMonth(m)); });
    var W = Math.max(300, Math.floor(box.clientWidth)), H = 250;
    var padL = 46, padR = 6, padT = 12, padB = 28;
    var innerW = W - padL - padR, innerH = H - padT - padB;
    var scale = niceScale(Math.max.apply(null, inc.concat(exp).concat([1])), 4);
    function yAt(v) { return padT + innerH - v / scale.max * innerH; }
    var slot = innerW / months.length;
    var bw = Math.max(4, Math.min(20, slot * 0.3)), gap = 3;
    var out = "";
    for (var v = 0; v <= scale.max + 1e-9; v += scale.step) {
      var gy = yAt(v).toFixed(1);
      out += '<line x1="' + padL + '" x2="' + (W - padR) + '" y1="' + gy + '" y2="' + gy + '" stroke="' + (v === 0 ? "var(--baseline)" : "var(--gridline)") + '"/>' +
        '<text x="' + (padL - 8) + '" y="' + (Number(gy) + 3.5) + '" text-anchor="end" class="chart-axis">' + compactMoney(v) + '</text>';
    }
    // Il mese selezionato è l'ultimo: ha uno sfondo di evidenza.
    out += '<rect x="' + (padL + slot * 11 + 2).toFixed(1) + '" y="' + padT + '" width="' + (slot - 4).toFixed(1) + '" height="' + innerH + '" rx="6" fill="var(--accent-wash)"/>';
    var summary = [];
    months.forEach(function (m, i) {
      var cx = padL + slot * i + slot / 2;
      var label = new Date(parseInt(m.slice(0, 4), 10), parseInt(m.slice(5, 7), 10) - 1, 1)
        .toLocaleDateString("it-IT", { month: "short" }).replace(".", "");
      if (m.slice(5, 7) === "01") label += " " + m.slice(2, 4);
      if (slot >= 34 || i % 2 === 1) out += '<text x="' + cx.toFixed(1) + '" y="' + (H - 8) + '" text-anchor="middle" class="chart-axis">' + label + '</text>';
      [[inc[i], "var(--good)", -bw - gap / 2], [exp[i], "var(--critical)", gap / 2]].forEach(function (b) {
        if (b[0] <= 0) return;
        var top = yAt(b[0]);
        out += '<rect x="' + (cx + b[2]).toFixed(1) + '" y="' + top.toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + (padT + innerH - top).toFixed(1) + '" rx="3" fill="' + b[1] + '"/>';
      });
      var net = inc[i] - exp[i];
      var tip = capitalize(formatMonthLabel(m)) + "|Entrate: " + formatMoney(inc[i]) + "|Uscite: " + formatMoney(exp[i]) + "|Saldo: " + signedMoney(net);
      out += '<rect x="' + (padL + slot * i).toFixed(1) + '" y="' + padT + '" width="' + slot.toFixed(1) + '" height="' + innerH + '" fill="transparent" data-tip="' + escapeHtml(tip) + '"/>';
      summary.push(capitalize(formatMonthLabel(m)) + ": entrate " + formatMoney(inc[i]) + ", uscite " + formatMoney(exp[i]));
    });
    box.innerHTML = '<svg width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="' +
      escapeHtml("Entrate e uscite degli ultimi dodici mesi. " + summary.join("; ")) + '">' + out + '</svg>';
    wireChartTips(box);
  }

  // Spesa cumulata giorno per giorno, confrontata col mese precedente e con
  // il budget totale (somma dei limiti impostati).
  function renderCumulativeChart(box, ym) {
    var days = daysInMonth(parseInt(ym.slice(0, 4), 10), parseInt(ym.slice(5, 7), 10));
    var thisMonth = monthKeyFromDate(new Date());
    var lastDay = ym < thisMonth ? days : ym === thisMonth ? new Date().getDate() : 0;
    function cumulative(list) {
      var perDay = [];
      for (var i = 0; i < days; i++) perDay.push(0);
      list.forEach(function (e) {
        var d = Math.min(days, Math.max(1, parseInt(e.date.slice(8, 10), 10) || 1));
        perDay[d - 1] += Number(e.amount) || 0;
      });
      var acc = 0;
      return perDay.map(function (v) { acc += v; return acc; });
    }
    var cur = cumulative(expensesForMonth(ym));
    var prev = cumulative(expensesForMonth(addMonths(ym, -1)));
    var budgetTotal = getCategories("expense").reduce(function (s, c) { return s + (state.budgets[c.slug] || 0); }, 0);
    var curTotal = lastDay ? cur[lastDay - 1] : 0;
    var maxV = Math.max(curTotal, prev[days - 1], budgetTotal, 1);

    var W = Math.max(300, Math.floor(box.clientWidth)), H = 250;
    var padL = 46, padR = 12, padT = 14, padB = 28;
    var innerW = W - padL - padR, innerH = H - padT - padB;
    var scale = niceScale(maxV, 4);
    function xAt(d) { return padL + (d - 1) / (days - 1) * innerW; }
    function yAt(v) { return padT + innerH - v / scale.max * innerH; }
    function path(series, upTo) {
      var p = "";
      for (var d = 1; d <= upTo; d++) p += (d === 1 ? "M" : "L") + xAt(d).toFixed(1) + "," + yAt(series[d - 1]).toFixed(1) + " ";
      return p;
    }
    var out = "";
    for (var v = 0; v <= scale.max + 1e-9; v += scale.step) {
      var gy = yAt(v).toFixed(1);
      out += '<line x1="' + padL + '" x2="' + (W - padR) + '" y1="' + gy + '" y2="' + gy + '" stroke="' + (v === 0 ? "var(--baseline)" : "var(--gridline)") + '"/>' +
        '<text x="' + (padL - 8) + '" y="' + (Number(gy) + 3.5) + '" text-anchor="end" class="chart-axis">' + compactMoney(v) + '</text>';
    }
    // Etichette ogni 5 giorni, più l'ultimo (senza sovrapporsi a quello prima).
    var ticks = [1, 5, 10, 15, 20, 25].filter(function (d) { return days - d >= 2; });
    ticks.push(days);
    ticks.forEach(function (d) {
      out += '<text x="' + xAt(d).toFixed(1) + '" y="' + (H - 8) + '" text-anchor="middle" class="chart-axis">' + d + '</text>';
    });
    if (budgetTotal > 0) {
      var by = yAt(budgetTotal).toFixed(1);
      out += '<line x1="' + padL + '" x2="' + (W - padR) + '" y1="' + by + '" y2="' + by + '" stroke="var(--warning)" stroke-width="1.5" stroke-dasharray="6 4"/>' +
        '<text x="' + (W - padR) + '" y="' + (Number(by) - 6) + '" text-anchor="end" class="chart-axis" style="fill:var(--warning-text)">Budget\u00a0' + compactMoney(budgetTotal) + '</text>';
    }
    out += '<path d="' + path(prev, days) + '" fill="none" stroke="var(--ink-muted)" stroke-width="1.75" stroke-dasharray="5 4" stroke-linecap="round" stroke-linejoin="round"/>';
    if (lastDay) {
      out += '<path d="' + path(cur, lastDay) + 'L' + xAt(lastDay).toFixed(1) + ',' + yAt(0).toFixed(1) + ' L' + xAt(1).toFixed(1) + ',' + yAt(0).toFixed(1) + ' Z" fill="var(--accent)" opacity="0.12"/>' +
        '<path d="' + path(cur, lastDay) + '" fill="none" stroke="var(--accent)" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>' +
        '<circle cx="' + xAt(lastDay).toFixed(1) + '" cy="' + yAt(cur[lastDay - 1]).toFixed(1) + '" r="4.5" fill="var(--accent)"/>';
    }
    out += '<line class="chart-guide" y1="' + padT + '" y2="' + (padT + innerH) + '" stroke="var(--baseline)" stroke-width="1" visibility="hidden"/>';
    var stripW = innerW / (days - 1);
    for (var d = 1; d <= days; d++) {
      var tip = "Giorno " + d + "|Questo mese: " + (d <= lastDay ? formatMoney(cur[d - 1]) : "—") + "|Mese precedente: " + formatMoney(prev[d - 1]);
      out += '<rect x="' + Math.max(padL, xAt(d) - stripW / 2).toFixed(1) + '" y="' + padT + '" width="' + stripW.toFixed(1) + '" height="' + innerH + '" fill="transparent" data-gx="' + xAt(d).toFixed(1) + '" data-tip="' + escapeHtml(tip) + '"/>';
    }
    box.innerHTML = '<svg width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="' +
      escapeHtml("Spesa cumulata nel mese: " + formatMoney(curTotal) + " finora, " + formatMoney(prev[days - 1]) + " nel mese precedente" +
        (budgetTotal > 0 ? ", budget totale " + formatMoney(budgetTotal) : "")) + '">' + out + '</svg>';
    wireChartTips(box);
  }

  // Ciambella delle uscite per categoria con legenda a fianco.
  function renderDonut(box, rows, total) {
    if (!rows.length) { box.innerHTML = emptyStateHtml("Nessuna spesa in questo mese: niente da mostrare ancora.", null, null); return; }
    var MAX_SLICES = 7;
    var shown = rows.slice(0, MAX_SLICES);
    if (rows.length > MAX_SLICES) {
      shown.push({ cat: { name: "Altre categorie", color: "var(--cat-altro)" }, amount: totalOf(rows.slice(MAX_SLICES)) });
    }
    var size = 200, c = size / 2, r = 74, sw = 28, C = 2 * Math.PI * r, offset = 0;
    var slices = shown.map(function (x) {
      var len = x.amount / total * C;
      var dash = Math.max(0.01, len - (shown.length > 1 ? 1.5 : 0));
      var tip = x.cat.name + "|" + formatMoney(x.amount) + " · " + (x.amount / total * 100).toFixed(0) + "%";
      var circle = '<circle cx="' + c + '" cy="' + c + '" r="' + r + '" fill="none" stroke="' + safeColor(x.cat.color) + '" stroke-width="' + sw +
        '" stroke-dasharray="' + dash.toFixed(2) + " " + (C - dash).toFixed(2) + '" stroke-dashoffset="' + (-offset).toFixed(2) +
        '" transform="rotate(-90 ' + c + " " + c + ')" data-tip="' + escapeHtml(tip) + '"/>';
      offset += len;
      return circle;
    }).join("");
    var legend = shown.map(function (x) {
      return '<div class="donut-legend-row"><span class="cat-dot" style="background:' + safeColor(x.cat.color) + '"></span>' +
        '<span class="donut-legend-name">' + escapeHtml(x.cat.name) + '</span>' +
        '<span class="num">' + formatMoney(x.amount) + '</span><span class="pct">' + (x.amount / total * 100).toFixed(0) + '%</span></div>';
    }).join("");
    box.innerHTML = '<div class="donut-wrap"><div class="donut-chart"><svg width="' + size + '" height="' + size + '" viewBox="0 0 ' + size + " " + size + '" role="img" aria-label="' +
      escapeHtml("Uscite per categoria: " + shown.map(function (x) { return x.cat.name + " " + formatMoney(x.amount); }).join(", ")) + '">' + slices +
      '<text x="' + c + '" y="' + (c - 2) + '" text-anchor="middle" class="donut-total num">' + compactMoney(total) + '</text>' +
      '<text x="' + c + '" y="' + (c + 16) + '" text-anchor="middle" class="chart-axis">uscite</text></svg></div>' +
      '<div class="donut-legend">' + legend + '</div></div>';
    wireChartTips(box.querySelector(".donut-chart"));
  }

  // Variazione in % rispetto al mese precedente; null se non c'è un termine di confronto.
  function pctChange(cur, prev) { return prev ? (cur - prev) / prev * 100 : null; }
  // `upIsGood`: per le entrate salire è un bene, per le uscite no.
  function deltaHtml(cur, prev, upIsGood) {
    var p = pctChange(cur, prev);
    if (p === null) return '<div class="stat-delta">— vs mese prec.</div>';
    var rounded = Math.round(p);
    if (rounded === 0) return '<div class="stat-delta">Invariato vs mese prec.</div>';
    return '<div class="stat-delta ' + ((p > 0) === upIsGood ? "good" : "bad") + '">' + (p > 0 ? "▲" : "▼") + " " + Math.abs(rounded) + '% vs mese prec.</div>';
  }

  function renderStatsWide(el) {
    var ym = state.currentMonth, prevYm = addMonths(ym, -1);
    var monthExpenses = expensesForMonth(ym), monthIncomes = incomesForMonth(ym);
    var expenseTotal = totalOf(monthExpenses), incomeTotal = totalOf(monthIncomes);
    var net = incomeTotal - expenseTotal;
    var prevExpenseTotal = totalOf(expensesForMonth(prevYm)), prevIncomeTotal = totalOf(incomesForMonth(prevYm));
    var prevNet = prevIncomeTotal - prevExpenseTotal;
    var bySlugExpense = sumByCategory(monthExpenses), bySlugIncome = sumByCategory(monthIncomes);
    var prevBySlug = sumByCategory(expensesForMonth(prevYm));

    function rowsFor(kind, map) {
      return getCategories(kind).map(function (c) { return { cat: c, amount: map[c.slug] || 0 }; })
        .filter(function (x) { return x.amount > 0; }).sort(function (a, b) { return b.amount - a.amount; });
    }
    var expenseRows = rowsFor("expense", bySlugExpense);
    var incomeRows = rowsFor("income", bySlugIncome);

    var daysElapsed = daysElapsedIn(ym);
    var avgPerDay = daysElapsed ? formatMoney(expenseTotal / daysElapsed) : "—";
    var savings = incomeTotal > 0 ? Math.round(net / incomeTotal * 100) : null;
    var netDiff = net - prevNet;

    function tile(label, value, extra, cls) {
      return '<div class="stat-tile"><div class="stat-tile-label">' + label + '</div>' +
        '<div class="stat-tile-value num ' + (cls || "") + '">' + value + '</div>' + (extra || "") + '</div>';
    }
    var html = '<div class="stats-grid"><div class="stats-kpis">' +
      tile("Entrate", formatMoney(incomeTotal), deltaHtml(incomeTotal, prevIncomeTotal, true)) +
      tile("Uscite", formatMoney(expenseTotal), deltaHtml(expenseTotal, prevExpenseTotal, false)) +
      tile("Saldo", (net < 0 ? "−" : "") + formatMoney(Math.abs(net)),
        '<div class="stat-delta ' + (netDiff === 0 ? "" : netDiff > 0 ? "good" : "bad") + '">' + (netDiff === 0 ? "Invariato" : (netDiff > 0 ? "▲ " : "▼ ") + formatMoney(Math.abs(netDiff))) + ' vs mese prec.</div>', signClass(net)) +
      tile("Risparmio", savings === null ? "—" : savings + "%", '<div class="stat-delta">' + (savings === null ? "Nessuna entrata nel mese" : "del reddito del mese") + '</div>', savings === null ? "" : signClass(savings)) +
      tile("Media/giorno (uscite)", avgPerDay, '<div class="stat-delta">' + (daysElapsed ? "su " + daysElapsed + (daysElapsed === 1 ? " giorno" : " giorni") : "mese non ancora iniziato") + '</div>') +
      '</div>';

    html += '<section class="card panel span-6"><div class="panel-head"><h4>Entrate e uscite</h4>' +
      '<div class="trend-legend"><span class="trend-legend-item"><span class="dot income"></span>Entrate</span><span class="trend-legend-item"><span class="dot expense"></span>Uscite</span><span class="panel-sub">ultimi 12 mesi</span></div></div>' +
      '<div class="chart-box" id="chartMonths"></div></section>';
    html += '<section class="card panel span-6"><div class="panel-head"><h4>Uscite per categoria</h4></div><div id="chartDonut"></div></section>';
    html += '<section class="card panel span-6"><div class="panel-head"><h4>Spesa cumulata nel mese</h4>' +
      '<div class="trend-legend"><span class="trend-legend-item"><span class="line-key"></span>Questo mese</span><span class="trend-legend-item"><span class="line-key dashed"></span>Mese precedente</span></div></div>' +
      '<div class="chart-box" id="chartCum"></div></section>';
    html += '<section class="card panel span-6"><div class="panel-head"><h4>Entrate per categoria</h4></div>' +
      (incomeRows.length ? categoryBarRowsHtml(incomeRows, incomeTotal) : emptyStateHtml("Nessuna entrata in questo mese: niente da mostrare ancora.", null, null)) + '</section>';

    // Dettaglio per categoria, con il confronto col mese prima e il budget.
    var slugs = getCategories("expense").map(function (c) { return c.slug; })
      .filter(function (s) { return (bySlugExpense[s] || 0) > 0 || (prevBySlug[s] || 0) > 0; })
      .sort(function (a, b) { return (bySlugExpense[b] || 0) - (bySlugExpense[a] || 0); });
    html += '<section class="card panel span-12"><div class="panel-head"><h4>Dettaglio uscite per categoria</h4></div>';
    if (!slugs.length) {
      html += emptyStateHtml("Nessuna spesa in questo mese e in quello precedente.", null, null);
    } else {
      html += '<div class="table-scroll"><table class="tx-table stats-table"><thead><tr><th>Categoria</th><th class="col-amount">Questo mese</th><th class="col-amount">Quota</th>' +
        '<th class="col-amount">Mese prec.</th><th class="col-amount">Variazione</th><th class="col-budget">Budget</th></tr></thead><tbody>' +
        slugs.map(function (s) {
          var cat = catByslug(s), curV = bySlugExpense[s] || 0, prevV = prevBySlug[s] || 0, diff = curV - prevV;
          var limit = state.budgets[s] || 0;
          var budgetCell = limit > 0
            ? '<span class="status-pill ' + statusForPct(curV / limit) + '">' + Math.round(curV / limit * 100) + '%</span> <span class="budget-of">di ' + formatMoney(limit) + '</span>'
            : '<span class="budget-of">—</span>';
          return '<tr><td><span class="cat-dot" style="background:' + safeColor(cat.color) + '"></span>' + escapeHtml(cat.name) + '</td>' +
            '<td class="col-amount num">' + formatMoney(curV) + '</td>' +
            '<td class="col-amount num">' + (expenseTotal ? Math.round(curV / expenseTotal * 100) + "%" : "—") + '</td>' +
            '<td class="col-amount num">' + formatMoney(prevV) + '</td>' +
            '<td class="col-amount num ' + (diff > 0 ? "bad" : diff < 0 ? "good" : "") + '">' + (diff === 0 ? "—" : signedMoney(diff)) + '</td>' +
            '<td class="col-budget">' + budgetCell + '</td></tr>';
        }).join("") +
        '</tbody><tfoot><tr><td>Totale</td><td class="col-amount num">' + formatMoney(expenseTotal) + '</td><td class="col-amount num">100%</td>' +
        '<td class="col-amount num">' + formatMoney(prevExpenseTotal) + '</td>' +
        '<td class="col-amount num ' + (expenseTotal > prevExpenseTotal ? "bad" : expenseTotal < prevExpenseTotal ? "good" : "") + '">' +
          (expenseTotal === prevExpenseTotal ? "—" : signedMoney(expenseTotal - prevExpenseTotal)) + '</td><td></td></tr></tfoot></table></div>';
    }
    html += '</section></div>';

    el.innerHTML = html;
    // I grafici si disegnano dopo l'inserimento: serve la larghezza reale dei contenitori.
    renderMonthlyBars(document.getElementById("chartMonths"), ym);
    renderCumulativeChart(document.getElementById("chartCum"), ym);
    renderDonut(document.getElementById("chartDonut"), expenseRows, expenseTotal);
  }

  /* ============================= BUDGET VIEW ============================= */
  function budgetMeterHtml(limitVal, spent) {
    if (!(limitVal > 0)) return '<div class="budget-meter-line">Speso finora: ' + formatMoney(spent) + ' — nessun limite impostato</div>';
    var pct = spent / limitVal;
    return '<div class="meter-track"><div class="meter-fill ' + statusForPct(pct) + '" style="width:' + Math.min(100, pct * 100) + '%"></div></div>' +
      '<div class="budget-meter-line">' + formatMoney(spent) + ' di ' + formatMoney(limitVal) + ' (' + (pct * 100).toFixed(0) + '%)</div>';
  }
  function renderBudget() {
    var el = document.getElementById("view-budget");
    var bySlug = sumByCategory(expensesForMonth(state.currentMonth));
    var cats = getCategories("expense");

    // Se l'utente sta scrivendo in un campo, un re-render completo gli
    // toglierebbe focus e tastiera (succede a ogni salvataggio o sync):
    // finché le categorie sono le stesse si aggiornano solo le barre.
    var rows = el.querySelectorAll(".budget-row");
    var active = document.activeElement;
    var editing = active && active.classList.contains("budget-input") && el.contains(active);
    var sameRows = rows.length === cats.length && cats.every(function (c, i) { return rows[i].dataset.slug === c.slug; });
    if (editing && sameRows) {
      cats.forEach(function (c, i) {
        var limitVal = state.budgets[c.slug] || 0;
        rows[i].querySelector(".budget-meter").innerHTML = budgetMeterHtml(limitVal, bySlug[c.slug] || 0);
        var input = rows[i].querySelector(".budget-input");
        if (input !== active) input.value = formatAmountInput(limitVal);
      });
      return;
    }

    var html = '<p style="font-size:13px;color:var(--ink-secondary);margin-bottom:14px">Imposta un tetto di spesa mensile per categoria. Il limite vale per tutti i mesi.</p>';
    html += '<div class="card' + (isWide() ? " budget-grid" : "") + '">' + cats.map(function (c) {
      var limitVal = state.budgets[c.slug] || 0;
      return '<div class="budget-row" data-slug="' + escapeHtml(c.slug) + '">' +
        '<div class="budget-row-head"><span class="cat-dot" style="background:' + safeColor(c.color) + '"></span>' +
        '<span class="mini-cat-name">' + escapeHtml(c.name) + '</span></div>' +
        '<div class="budget-input-wrap"><span>€</span><input type="text" inputmode="decimal" autocomplete="off" class="budget-input" value="' + formatAmountInput(limitVal) + '" placeholder="0" data-slug="' + escapeHtml(c.slug) + '" aria-label="Budget ' + escapeHtml(c.name) + '"></div>' +
        '<div class="budget-meter">' + budgetMeterHtml(limitVal, bySlug[c.slug] || 0) + '</div>' +
        '</div>';
    }).join("") + '</div>';

    el.innerHTML = html;
    el.querySelectorAll(".budget-input").forEach(function (input) {
      input.addEventListener("change", function () {
        var val = input.value.trim() === "" ? 0 : parseAmount(input.value);
        if (isNaN(val)) { showToast("Inserisci un importo valido."); input.value = formatAmountInput(state.budgets[input.dataset.slug] || 0); return; }
        val = Math.round(val * 100) / 100;
        if (val === (state.budgets[input.dataset.slug] || 0)) return;
        dbSetBudget(input.dataset.slug, val);
        showToast("Budget aggiornato");
      });
    });
  }

  /* ============================= RECURRING VIEW ============================= */
  var FREQ_UNIT_LABELS = { week: ["settimana", "settimane"], month: ["mese", "mesi"], year: ["anno", "anni"] };
  function frequencyLabel(r) {
    var n = parseInt(r.interval, 10) || 1;
    var words = FREQ_UNIT_LABELS[r.frequencyUnit] || FREQ_UNIT_LABELS.month;
    return n === 1 ? "ogni " + words[0] : "ogni " + n + " " + words[1];
  }
  // Sposta una data ISO avanti di `interval` unità (settimana/mese/anno).
  // Per mesi e anni si parte da `anchorDay`, il giorno originale della
  // ricorrenza, e lo si accorcia solo se il mese è più corto: così
  // 31 gen → 28 feb → 31 mar, invece di restare bloccati al 28.
  function advanceDate(iso, unit, interval, anchorDay) {
    var parts = iso.split("-").map(function (n) { return parseInt(n, 10); });
    var y = parts[0], m = parts[1], d = parts[2];
    if (unit === "week") return isoFromDate(new Date(y, m - 1, d + 7 * interval));
    var day = anchorDay || d;
    if (unit === "year") {
      var ny = y + interval;
      return ny + "-" + pad2(m) + "-" + pad2(Math.min(day, daysInMonth(ny, m)));
    }
    var totalMonths = (m - 1) + interval;
    var newY = y + Math.floor(totalMonths / 12);
    var newM = (totalMonths % 12) + 1;
    return newY + "-" + pad2(newM) + "-" + pad2(Math.min(day, daysInMonth(newY, newM)));
  }
  // I documenti precedenti ad `anchorDay` usano `dayOfMonth` (formato
  // legacy) o, in mancanza, il giorno della prossima scadenza.
  function recurringAnchorDay(r) {
    return parseInt(r.anchorDay, 10) || parseInt(r.dayOfMonth, 10) || parseInt(baseNextDue(r).slice(8, 10), 10);
  }
  // Ricorrenti create prima dell'introduzione delle frequenze flessibili
  // avevano solo `dayOfMonth` + `lastAppliedMonth`: qui si deriva la prossima
  // scadenza per quei documenti finché non vengono migrati al primo utilizzo.
  function baseNextDue(r) {
    if (r.nextDueDate) return r.nextDueDate;
    var day = parseInt(r.dayOfMonth, 10) || 1;
    var base = r.lastAppliedMonth ? addMonths(r.lastAppliedMonth, 1) : monthKeyFromDate(new Date());
    var y = parseInt(base.slice(0, 4), 10), m = parseInt(base.slice(5, 7), 10);
    return base + "-" + pad2(Math.min(day, daysInMonth(y, m)));
  }

  /* --- Evoluzione di una ricorrente nel tempo ---
     Oltre a importo e frequenza, un documento può avere:
       endDate    ultima data (inclusa) in cui la ricorrente è dovuta
       changes    [{ from, amount }]  importo valido da una data in poi
       overrides  { "aaaa-mm-gg": importo }  importo di una sola scadenza
       skips      ["aaaa-mm-gg"]  scadenze da non registrare
     Le scadenze già registrate sono movimenti a sé: modificare una
     ricorrente non le tocca. */
  var ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
  function recSkips(r) {
    return Array.isArray(r.skips) ? r.skips.filter(function (d) { return ISO_DATE.test(d); }) : [];
  }
  function recChanges(r) {
    return (Array.isArray(r.changes) ? r.changes : [])
      .filter(function (c) { return c && ISO_DATE.test(c.from) && isFinite(Number(c.amount)); })
      .map(function (c) { return { from: c.from, amount: Number(c.amount) }; })
      .sort(function (a, b) { return a.from < b.from ? -1 : a.from > b.from ? 1 : 0; });
  }
  function recOverrides(r) {
    return r.overrides && typeof r.overrides === "object" ? r.overrides : {};
  }
  function recEndDate(r) { return typeof r.endDate === "string" && ISO_DATE.test(r.endDate) ? r.endDate : ""; }
  // Importo dovuto alla data indicata: l'eccezione di quella scadenza, se c'è,
  // altrimenti l'ultimo cambio d'importo entrato in vigore, altrimenti quello base.
  function amountAt(r, date, ignoreOverride) {
    var ov = recOverrides(r);
    if (!ignoreOverride && Object.prototype.hasOwnProperty.call(ov, date) && isFinite(Number(ov[date]))) return Number(ov[date]);
    var amount = Number(r.amount) || 0;
    recChanges(r).forEach(function (c) { if (c.from <= date) amount = c.amount; });
    return amount;
  }
  // Prossima scadenza da registrare, saltando quelle escluse.
  function getNextDueDate(r) {
    var d = baseNextDue(r), skips = recSkips(r);
    if (!skips.length) return d;
    var unit = r.frequencyUnit || "month", interval = parseInt(r.interval, 10) || 1, anchor = recurringAnchorDay(r);
    for (var i = 0; i < 400 && skips.indexOf(d) !== -1; i++) d = advanceDate(d, unit, interval, anchor);
    return d;
  }
  function isFinishedRecurring(r) {
    var end = recEndDate(r);
    return !!end && getNextDueDate(r) > end;
  }
  function currentRecurringAmount(r) { return amountAt(r, getNextDueDate(r)); }
  // Scadenze da baseNextDue fino a `toISO` (e alla data di fine), comprese
  // quelle saltate, che restano visibili per poterle ripristinare.
  function recurringOccurrences(r, toISO) {
    var unit = r.frequencyUnit || "month", interval = parseInt(r.interval, 10) || 1, anchor = recurringAnchorDay(r);
    var end = recEndDate(r), skips = recSkips(r), ov = recOverrides(r);
    var d = baseNextDue(r), out = [];
    for (var i = 0; i < 600 && d <= toISO && (!end || d <= end); i++) {
      out.push({
        date: d, amount: amountAt(r, d), skipped: skips.indexOf(d) !== -1,
        overridden: Object.prototype.hasOwnProperty.call(ov, d)
      });
      d = advanceDate(d, unit, interval, anchor);
    }
    return out;
  }
  // La data dell'`n`-esima scadenza a partire da `startISO` (inclusa).
  function dateOfNthOccurrence(startISO, unit, interval, anchor, n) {
    var d = startISO;
    for (var i = 1; i < n; i++) d = advanceDate(d, unit, interval, anchor);
    return d;
  }
  function previousDayISO(iso) {
    var p = iso.split("-").map(function (n) { return parseInt(n, 10); });
    return isoFromDate(new Date(p[0], p[1] - 1, p[2] - 1));
  }
  function getPendingRecurring() {
    var today = todayISO();
    return state.recurring.filter(function (r) { return r.active && !isFinishedRecurring(r) && getNextDueDate(r) <= today; });
  }
  function recurringKind(r){ return r.kind === "income" ? "income" : "expense"; }

  // Blocco della Home a schermo largo: le prossime scadenze delle ricorrenti
  // attive, quelle già scadute (da aggiungere) in testa e in evidenza.
  function upcomingRecurringHtml() {
    var today = todayISO();
    var upcoming = state.recurring.filter(function (r) { return r.active && !isFinishedRecurring(r); })
      .sort(function (a, b) { return getNextDueDate(a) < getNextDueDate(b) ? -1 : 1; })
      .slice(0, 6);
    var html = '<div class="home-block home-due"><div class="section-title" style="display:flex;justify-content:space-between;align-items:center">' +
      '<span>Prossime scadenze</span><button class="link-btn" id="goRecurringBtn" style="margin:0">Gestisci</button></div>';
    if (!upcoming.length) {
      return html + emptyStateHtml("Nessuna ricorrente attiva.", null, null) + '</div>';
    }
    return html + '<div class="card">' + upcoming.map(function (r) {
      var cat = catByslug(r.category);
      var isIncome = recurringKind(r) === "income";
      var due = getNextDueDate(r);
      var overdue = due <= today;
      return '<div class="due-row"><span class="cat-dot" style="background:' + safeColor(cat.color) + '"></span>' +
        '<span class="tx-main"><span class="tx-title">' + escapeHtml(r.name) + '</span>' +
        '<span class="tx-sub' + (overdue ? " overdue" : "") + '">' + (overdue ? "Da aggiungere · " : "") + formatShortDate(due) + ' · ' + frequencyLabel(r) + '</span></span>' +
        '<span class="tx-amount num' + (isIncome ? " income" : "") + '">' + (isIncome ? "+" : "") + formatMoney(amountAt(r, due)) + '</span></div>';
    }).join("") + '</div></div>';
  }

  function recurringSectionHtml(title, list, kind, addBtnId, emptyBtnId) {
    var html = '<div class="section-title" style="display:flex;justify-content:space-between;align-items:center"><span>' + title + '</span>' +
      '<button type="button" class="recurring-add-btn" id="' + addBtnId + '" aria-label="' + (kind === "income" ? "Aggiungi entrata ricorrente" : "Aggiungi spesa ricorrente") + '">+ Nuova</button></div>';
    if (list.length) {
      html += '<div class="card">' + list.map(function (r) {
        var cat = catByslug(r.category);
        var isIncome = kind === "income";
        return '<div class="recurring-row" data-id="' + escapeHtml(r.id) + '">' +
          '<span class="cat-dot" style="background:' + safeColor(cat.color) + '"></span>' +
          '<button type="button" class="recurring-main"><span class="recurring-title">' + escapeHtml(r.name) + '</span>' +
          '<span class="recurring-sub">' + (isIncome ? "+" : "") + formatMoney(currentRecurringAmount(r)) + ' · ' + frequencyLabel(r) + ' · ' + escapeHtml(cat.name) + recurringEndNote(r) + '</span></button>' +
          '<button type="button" class="switch' + (r.active ? " on" : "") + '" role="switch" aria-checked="' + !!r.active + '" data-toggle="' + escapeHtml(r.id) + '" aria-label="' + escapeHtml(r.name) + ' attiva"></button>' +
          '</div>';
      }).join("") + '</div>';
    } else {
      html += emptyStateHtml(
        kind === "income" ? "Nessuna entrata ricorrente configurata. Aggiungi lo stipendio o altre entrate fisse." : "Nessuna spesa ricorrente configurata. Aggiungi abbonamenti o bollette che si ripetono nel tempo.",
        "Aggiungi ricorrente", emptyBtnId
      );
    }
    return html;
  }

  function renderRecurring() {
    var el = document.getElementById("view-recurring");
    var pending = getPendingRecurring();
    var expenseRecurring = state.recurring.filter(function (r) { return recurringKind(r) === "expense"; });
    var incomeRecurring = state.recurring.filter(function (r) { return recurringKind(r) === "income"; });
    var html = "";

    if (pending.length) {
      html += '<div class="section-title">Da aggiungere</div><div class="card">' +
        pending.map(function (r) {
          var cat = catByslug(r.category);
          var isIncome = recurringKind(r) === "income";
          return '<div class="pending-item" data-id="' + escapeHtml(r.id) + '"><span class="cat-dot" style="background:' + safeColor(cat.color) + '"></span>' +
            '<div class="tx-main"><div class="tx-title">' + escapeHtml(r.name) + '</div><div class="tx-sub">' + escapeHtml(cat.name) + ' · ' + formatShortDate(getNextDueDate(r)) + ' · ' + (isIncome ? "+" : "") + formatMoney(currentRecurringAmount(r)) + '</div></div>' +
            '<button type="button" class="btn-small" data-apply="' + escapeHtml(r.id) + '" aria-label="Aggiungi ' + escapeHtml(r.name) + '">Aggiungi</button></div>';
        }).join("") +
        (pending.length > 1 ? '<button class="btn-ghost" id="applyAllBtn" style="margin-top:12px">Aggiungi tutte (' + pending.length + ')</button>' : "") +
        '</div>';
    }

    // Su schermo largo spese ed entrate stanno affiancate.
    var wide = isWide();
    if (wide) html += '<div class="rec-cols"><div class="rec-col">';
    html += recurringSectionHtml("Spese ricorrenti", expenseRecurring, "expense", "addRecurringExpBtn", "recurringEmptyAddBtnExpense");
    if (wide) html += '</div><div class="rec-col">';
    html += recurringSectionHtml("Entrate ricorrenti", incomeRecurring, "income", "addRecurringIncBtn", "recurringEmptyAddBtnIncome");
    if (wide) html += '</div></div>';
    // Da telefono la previsione non ha una voce nella tabbar: si apre da qui.
    if (!wide) html += '<button type="button" class="btn-ghost" id="goForecast" style="margin-top:18px">Previsione mensile →</button>';

    el.innerHTML = html;
    var goForecast = document.getElementById("goForecast");
    if (goForecast) goForecast.addEventListener("click", function () { setView("forecast"); });

    el.querySelectorAll("[data-apply]").forEach(function (btn) {
      btn.addEventListener("click", function () { btn.disabled = true; applyRecurring(btn.dataset.apply); });
    });
    var applyAllBtn = document.getElementById("applyAllBtn");
    if (applyAllBtn) applyAllBtn.addEventListener("click", function () {
      getPendingRecurring().forEach(function (r) { applyRecurring(r.id); });
    });
    el.querySelectorAll("[data-toggle]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var r = state.recurring.find(function (x) { return x.id === btn.dataset.toggle; });
        if (r) dbUpdateRecurring(r.id, { active: !r.active });
      });
    });
    el.querySelectorAll(".recurring-row").forEach(function (row) {
      row.addEventListener("click", function (e) {
        if (e.target.closest("[data-toggle]")) return;
        var r = state.recurring.find(function (x) { return x.id === row.dataset.id; });
        if (r) openRecurringDetail(r);
      });
    });
    var addRecurringExpBtn = document.getElementById("addRecurringExpBtn");
    if (addRecurringExpBtn) addRecurringExpBtn.addEventListener("click", function () { openAddRecurringSheet("expense"); });
    var addRecurringIncBtn = document.getElementById("addRecurringIncBtn");
    if (addRecurringIncBtn) addRecurringIncBtn.addEventListener("click", function () { openAddRecurringSheet("income"); });
    var recurringEmptyAddBtnExpense = document.getElementById("recurringEmptyAddBtnExpense");
    if (recurringEmptyAddBtnExpense) recurringEmptyAddBtnExpense.addEventListener("click", function () { openAddRecurringSheet("expense"); });
    var recurringEmptyAddBtnIncome = document.getElementById("recurringEmptyAddBtnIncome");
    if (recurringEmptyAddBtnIncome) recurringEmptyAddBtnIncome.addEventListener("click", function () { openAddRecurringSheet("income"); });
  }

  // id ricorrente → scadenza già registrata. Evita il doppio inserimento se
  // si tocca due volte (o "Aggiungi tutte") prima che lo stato si aggiorni.
  var appliedRecurring = {};
  function applyRecurring(id) {
    var r = state.recurring.find(function (x) { return x.id === id; });
    if (!r) return;
    var dueDate = getNextDueDate(r);
    if (appliedRecurring[r.id] === dueDate) return;
    appliedRecurring[r.id] = dueDate;
    var unit = r.frequencyUnit || "month";
    var interval = parseInt(r.interval, 10) || 1;
    var anchorDay = recurringAnchorDay(r);
    var kind = recurringKind(r);
    var data = {
      amount: amountAt(r, dueDate),
      category: r.category,
      date: dueDate,
      note: r.name,
      recurringId: r.id,
      createdAt: new Date().toISOString()
    };
    var update = {
      kind: kind,
      frequencyUnit: unit,
      interval: interval,
      anchorDay: anchorDay,
      nextDueDate: advanceDate(dueDate, unit, interval, anchorDay)
    };
    // Le eccezioni delle scadenze ormai passate non servono più.
    if (recSkips(r).length) update.skips = recSkips(r).filter(function (d) { return d > dueDate; });
    var ov = recOverrides(r), ovKeys = Object.keys(ov);
    if (ovKeys.length) {
      update.overrides = {};
      ovKeys.forEach(function (k) { if (k > dueDate) update.overrides[k] = ov[k]; });
    }
    dbApplyRecurring(kind, data, r.id, update).then(function (ok) { if (!ok) delete appliedRecurring[r.id]; });
    showToast("Aggiunta: " + r.name);
  }

  // Campo "Termine" condiviso da creazione e modifica: mai, dopo N scadenze
  // (contate dalla prossima) oppure in una data.
  function endFieldHtml(endDate) {
    return '<div class="field"><label for="recEnd">Termine</label><select id="recEnd" class="field-select">' +
        '<option value="never"' + (endDate ? "" : " selected") + '>Non termina</option>' +
        '<option value="count">Dopo un numero di scadenze</option>' +
        '<option value="date"' + (endDate ? " selected" : "") + '>In una data</option></select></div>' +
      '<div class="field" id="recEndCountWrap" hidden><label for="recEndCount">Numero di scadenze (compresa la prossima)</label>' +
        '<input type="number" inputmode="numeric" id="recEndCount" min="1" max="600" placeholder="Es. 3"></div>' +
      '<div class="field" id="recEndDateWrap" hidden><label for="recEndDate">Ultima scadenza entro il</label>' +
        '<input type="date" id="recEndDate" value="' + escapeHtml(endDate || "") + '"></div>';
  }
  function wireEndField() {
    var select = document.getElementById("recEnd");
    function sync() {
      document.getElementById("recEndCountWrap").hidden = select.value !== "count";
      document.getElementById("recEndDateWrap").hidden = select.value !== "date";
    }
    select.addEventListener("change", sync);
    sync();
  }
  // → { value } con la data di fine ("" se non termina) oppure { error }.
  function readEndField(startISO, unit, interval, anchor) {
    var mode = document.getElementById("recEnd").value;
    if (mode === "never") return { value: "" };
    if (mode === "count") {
      var n = parseInt(document.getElementById("recEndCount").value, 10);
      if (!n || n < 1 || n > 600) return { error: "Inserisci il numero di scadenze (da 1 a 600)." };
      return { value: dateOfNthOccurrence(startISO, unit, interval, anchor, n) };
    }
    var d = document.getElementById("recEndDate").value;
    if (!d) return { error: "Scegli la data di fine." };
    if (d < startISO) return { error: "La data di fine precede la prossima scadenza." };
    return { value: d };
  }
  function recurringEndNote(r) {
    var end = recEndDate(r);
    if (!end) return "";
    return isFinishedRecurring(r) ? " · terminata" : " · fino al " + formatShortDate(end);
  }

  function openAddRecurringSheet(kind) {
    kind = kind || "expense";
    var isIncome = kind === "income";
    var defaultCat = isIncome ? "stipendio" : "abbonamenti";
    var html = '<form id="recForm" novalidate>' +
      '<h3>' + (isIncome ? "Nuova entrata ricorrente" : "Nuova spesa ricorrente") + '</h3>' +
      '<div class="field"><label for="recName">Nome</label><input type="text" id="recName" placeholder="' + (isIncome ? "Es. Stipendio" : "Es. Abbonamento palestra") + '" maxlength="80"></div>' +
      '<div class="field amount-field"><label for="recAmount">Importo</label><input type="text" id="recAmount" inputmode="decimal" autocomplete="off" placeholder="0,00"></div>' +
      '<div class="field"><span class="field-label">Categoria</span>' + categoryGridHtml(defaultCat, "recCatGrid", kind) + '</div>' +
      '<div class="field"><span class="field-label" id="recFreqLabel">Frequenza</span><div class="freq-row" role="group" aria-labelledby="recFreqLabel">' +
        '<div class="field"><input type="number" inputmode="numeric" id="recInterval" min="1" max="99" value="1" aria-label="Ogni quanti"></div>' +
        '<div class="field"><select id="recUnit" aria-label="Unità">' +
          '<option value="week">Settimane</option>' +
          '<option value="month" selected>Mesi</option>' +
          '<option value="year">Anni</option>' +
        '</select></div>' +
      '</div></div>' +
      '<div class="field"><label for="recNextDate">Prossima scadenza</label><input type="date" id="recNextDate" value="' + todayISO() + '"></div>' +
      endFieldHtml("") +
      '<button type="submit" class="btn-primary">Salva</button>' +
      '</form>';
    openSheet(html);
    var selectedCat = defaultCat;
    wireCategoryGrid("recCatGrid", function (slug) { selectedCat = slug; }, kind);
    wireEndField();

    var intervalInput = document.getElementById("recInterval");
    var unitSelect = document.getElementById("recUnit");
    function updateUnitLabels() {
      var n = parseInt(intervalInput.value, 10) || 1;
      unitSelect.options[0].textContent = n === 1 ? "Settimana" : "Settimane";
      unitSelect.options[1].textContent = n === 1 ? "Mese" : "Mesi";
      unitSelect.options[2].textContent = n === 1 ? "Anno" : "Anni";
    }
    intervalInput.addEventListener("input", updateUnitLabels);
    updateUnitLabels();

    document.getElementById("recForm").addEventListener("submit", function (e) {
      e.preventDefault();
      var name = document.getElementById("recName").value.trim();
      var amount = parseAmount(document.getElementById("recAmount").value);
      var interval = parseInt(intervalInput.value, 10);
      var unit = unitSelect.value;
      var nextDate = document.getElementById("recNextDate").value || todayISO();
      if (!name) { showToast("Inserisci un nome."); return; }
      if (!amount || amount <= 0) { showToast("Inserisci un importo valido."); return; }
      if (!interval || interval < 1) interval = 1;
      var anchor = parseInt(nextDate.slice(8, 10), 10);
      var end = readEndField(nextDate, unit, interval, anchor);
      if (end.error) { showToast(end.error); return; }
      var data = {
        name: name,
        amount: Math.round(amount * 100) / 100,
        category: selectedCat,
        frequencyUnit: unit,
        interval: interval,
        anchorDay: anchor,
        nextDueDate: nextDate,
        active: true,
        kind: kind
      };
      if (end.value) data.endDate = end.value;
      dbAddRecurring(data);
      closeSheet();
      showToast(isIncome ? "Entrata ricorrente salvata" : "Spesa ricorrente salvata");
    });
  }

  // Modifica di una ricorrente. Nome e categoria valgono per tutte le scadenze
  // ancora da registrare; il nuovo importo vale dalla data scelta in poi
  // (quelle precedenti e i movimenti già registrati restano come sono).
  function openEditRecurringSheet(r) {
    var kind = recurringKind(r);
    var from = getNextDueDate(r);
    var html = '<form id="recEditForm" novalidate>' +
      '<h3>Modifica ricorrente</h3>' +
      '<div class="field"><label for="recName">Nome</label><input type="text" id="recName" value="' + escapeHtml(r.name) + '" maxlength="80"></div>' +
      '<div class="field amount-field"><label for="recAmount">Nuovo importo</label><input type="text" id="recAmount" inputmode="decimal" autocomplete="off" value="' + formatAmountInput(amountAt(r, from, true)) + '"></div>' +
      '<div class="field"><label for="recFrom">Valido dal</label><input type="date" id="recFrom" value="' + from + '">' +
        '<p class="field-hint">Il nuovo importo vale da questa data in poi. Le scadenze già registrate non cambiano.</p></div>' +
      '<div class="field"><span class="field-label">Categoria</span>' + categoryGridHtml(r.category, "recEditCatGrid", kind) + '</div>' +
      endFieldHtml(recEndDate(r)) +
      '<button type="submit" class="btn-primary">Salva modifiche</button>' +
      '</form>';
    openSheet(html);
    var selectedCat = r.category;
    wireCategoryGrid("recEditCatGrid", function (slug) { selectedCat = slug; }, kind);
    wireEndField();
    document.getElementById("recEditForm").addEventListener("submit", function (e) {
      e.preventDefault();
      var name = document.getElementById("recName").value.trim();
      var amount = parseAmount(document.getElementById("recAmount").value);
      var validFrom = document.getElementById("recFrom").value || from;
      if (!name) { showToast("Inserisci un nome."); return; }
      if (!amount || amount <= 0) { showToast("Inserisci un importo valido."); return; }
      amount = Math.round(amount * 100) / 100;
      var unit = r.frequencyUnit || "month", interval = parseInt(r.interval, 10) || 1, anchor = recurringAnchorDay(r);
      var end = readEndField(baseNextDue(r), unit, interval, anchor);
      if (end.error) { showToast(end.error); return; }
      var updates = { name: name, category: selectedCat, endDate: end.value || null };
      if (Math.abs(amount - amountAt(r, validFrom, true)) > 0.004) {
        updates.changes = recChanges(r).filter(function (c) { return c.from < validFrom; }).concat([{ from: validFrom, amount: amount }]);
        updates.overrides = overridesBefore(r, validFrom);
      }
      dbUpdateRecurring(r.id, updates);
      closeSheet();
      showToast("Ricorrente aggiornata");
    });
  }
  // Eccezioni delle singole scadenze precedenti a `date` (quelle da `date` in
  // poi cadono quando si ridefinisce l'importo "da qui in poi").
  function overridesBefore(r, date) {
    var ov = recOverrides(r), keep = {};
    Object.keys(ov).forEach(function (k) { if (k < date) keep[k] = ov[k]; });
    return keep;
  }

  // Una singola scadenza di una ricorrente: importo solo per quella o da lì
  // in poi, saltarla, oppure chiudere la ricorrente prima di essa.
  function openOccurrenceSheet(r, date) {
    var cat = catByslug(r.category);
    var skipped = recSkips(r).indexOf(date) !== -1;
    var html = '<h3 style="text-align:center">' + escapeHtml(r.name) + '</h3>' +
      '<div class="detail-cat"><span class="cat-dot" style="display:inline-block;background:' + safeColor(cat.color) + ';margin-right:6px;vertical-align:middle"></span>' +
        escapeHtml(formatDayHeading(date)) + (skipped ? " · saltata" : "") + '</div>' +
      '<div class="field amount-field"><label for="occAmount">Importo di questa scadenza</label>' +
        '<input type="text" id="occAmount" inputmode="decimal" autocomplete="off" value="' + formatAmountInput(amountAt(r, date)) + '"></div>' +
      '<div style="display:flex; flex-direction:column; gap:10px">' +
      '<button type="button" class="btn-primary" id="occFrom" style="margin-top:0">Da questa scadenza in poi</button>' +
      '<button type="button" class="btn-ghost" id="occOnly">Solo per questa scadenza</button>' +
      '<button type="button" class="btn-ghost" id="occSkip">' + (skipped ? "Ripristina questa scadenza" : "Salta questa scadenza") + '</button>' +
      '<button type="button" class="btn-danger" id="occEnd">Termina la ricorrente prima di questa</button>' +
      '<button type="button" class="btn-ghost" id="occClose">Chiudi</button></div>';
    openSheet(html);
    function readAmount() {
      var v = parseAmount(document.getElementById("occAmount").value);
      if (!v || v <= 0) { showToast("Inserisci un importo valido."); return null; }
      return Math.round(v * 100) / 100;
    }
    var unskipped = recSkips(r).filter(function (d) { return d !== date; });
    function done(msg) { closeSheet(); showToast(msg); }
    document.getElementById("occClose").addEventListener("click", closeSheet);
    document.getElementById("occOnly").addEventListener("click", function () {
      var v = readAmount(); if (v === null) return;
      var ov = Object.assign({}, recOverrides(r));
      if (Math.abs(v - amountAt(r, date, true)) < 0.005) delete ov[date]; else ov[date] = v;
      dbUpdateRecurring(r.id, { overrides: ov, skips: unskipped });
      done("Scadenza aggiornata");
    });
    document.getElementById("occFrom").addEventListener("click", function () {
      var v = readAmount(); if (v === null) return;
      dbUpdateRecurring(r.id, {
        changes: recChanges(r).filter(function (c) { return c.from < date; }).concat([{ from: date, amount: v }]),
        overrides: overridesBefore(r, date),
        skips: unskipped
      });
      done("Importo aggiornato da " + formatShortDate(date));
    });
    document.getElementById("occSkip").addEventListener("click", function () {
      dbUpdateRecurring(r.id, { skips: skipped ? unskipped : recSkips(r).concat([date]) });
      done(skipped ? "Scadenza ripristinata" : "Scadenza saltata");
    });
    wireConfirmButton(document.getElementById("occEnd"), function () {
      dbUpdateRecurring(r.id, { endDate: previousDayISO(date) });
      done("Ricorrente terminata");
    });
  }
  // Più scadenze nello stesso mese (frequenza settimanale): se ne sceglie una.
  function openOccurrenceList(r, occs) {
    var html = '<h3 style="text-align:center">' + escapeHtml(r.name) + '</h3><div style="display:flex; flex-direction:column; gap:8px; margin-top:12px">' +
      occs.map(function (o, i) {
        return '<button type="button" class="btn-ghost occ-pick" data-i="' + i + '" style="display:flex; justify-content:space-between"><span>' +
          escapeHtml(formatDayHeading(o.date)) + (o.skipped ? " · saltata" : "") + '</span><span class="num">' + formatMoney(o.amount) + '</span></button>';
      }).join("") + '<button type="button" class="btn-ghost" id="occListClose">Chiudi</button></div>';
    openSheet(html);
    document.getElementById("occListClose").addEventListener("click", closeSheet);
    sheetContent.querySelectorAll(".occ-pick").forEach(function (b) {
      b.addEventListener("click", function () { openOccurrenceSheet(r, occs[parseInt(b.dataset.i, 10)].date); });
    });
  }

  function openRecurringDetail(r) {
    var kind = recurringKind(r);
    var isIncome = kind === "income";
    var cat = catByslug(r.category);
    var today = todayISO();
    var upcomingChanges = recChanges(r).filter(function (c) { return c.from > today; });
    var html = '<h3 style="text-align:center">' + escapeHtml(r.name) + '</h3>' +
      '<div class="detail-amount' + (isIncome ? " income" : "") + '">' + (isIncome ? "+" : "") + formatMoney(currentRecurringAmount(r)) + '</div>' +
      '<div class="detail-cat"><span class="cat-dot" style="display:inline-block;background:' + safeColor(cat.color) + ';margin-right:6px;vertical-align:middle"></span>' + escapeHtml(cat.name) + '</div>' +
      '<div class="detail-row"><span>Tipo</span><span>' + (isIncome ? "Entrata" : "Spesa") + '</span></div>' +
      '<div class="detail-row"><span>Frequenza</span><span>' + frequencyLabel(r) + '</span></div>' +
      '<div class="detail-row"><span>Stato</span><span>' + (isFinishedRecurring(r) ? "Terminata" : r.active ? "Attiva" : "In pausa") + '</span></div>' +
      (isFinishedRecurring(r) ? '' : '<div class="detail-row"><span>Prossima scadenza</span><span>' + formatShortDate(getNextDueDate(r)) + '</span></div>') +
      (recEndDate(r) ? '<div class="detail-row"><span>Ultima scadenza entro il</span><span>' + formatShortDate(recEndDate(r)) + '</span></div>' : '') +
      upcomingChanges.map(function (c) {
        return '<div class="detail-row"><span>Dal ' + formatShortDate(c.from) + '</span><span>' + formatMoney(c.amount) + '</span></div>';
      }).join("") +
      '<div style="margin-top:18px; display:flex; flex-direction:column; gap:10px">' +
      '<button class="btn-primary" id="editRecBtn" style="margin-top:0">Modifica</button>' +
      '<button class="btn-ghost" id="forecastRecBtn">Vedi nella previsione</button>' +
      '<button class="btn-danger" id="deleteRecBtn">Elimina ricorrente</button>' +
      '<button class="btn-ghost" id="closeRecDetailBtn">Chiudi</button></div>';
    openSheet(html);
    document.getElementById("closeRecDetailBtn").addEventListener("click", closeSheet);
    document.getElementById("editRecBtn").addEventListener("click", function () { openEditRecurringSheet(r); });
    document.getElementById("forecastRecBtn").addEventListener("click", function () { closeSheet(); setView("forecast"); });
    wireConfirmButton(document.getElementById("deleteRecBtn"), function () {
      dbDeleteRecurring(r.id);
      closeSheet();
      showToast("Ricorrente eliminata");
    });
  }

  /* ============================= FORECAST VIEW ============================= */
  // Previsione mese per mese: le scadenze delle ricorrenti attive proiettate
  // in avanti (con fine, cambi d'importo ed eccezioni) più i movimenti già
  // registrati, anche con data futura. Le spese variabili non si prevedono.
  var FC_HORIZONS = [6, 12, 18, 24];
  function readFcStart() {
    try { var v = parseFloat(localStorage.getItem("savvy.fcStart")); return isFinite(v) ? v : 0; } catch (e) { return 0; }
  }
  var fcState = { months: 12, start: readFcStart(), showRegistered: true };
  var fcLast = null;

  // Come parseAmount, ma accetta il segno meno (il saldo può essere negativo).
  function parseSignedAmount(str) {
    var t = String(str || "").trim();
    if (t === "") return 0;
    var neg = /^[-−]/.test(t);
    var v = parseAmount(t.replace(/^[-−]\s*/, ""));
    return isNaN(v) ? NaN : (neg ? -v : v);
  }
  function fcMonthLabel(ym) {
    var d = new Date(parseInt(ym.slice(0, 4), 10), parseInt(ym.slice(5, 7), 10) - 1, 1);
    return d.toLocaleDateString("it-IT", { month: "short" }).replace(".", "") + " " + ym.slice(2, 4);
  }
  function fcStartMonth() {
    var now = monthKeyFromDate(new Date());
    return state.currentMonth > now ? state.currentMonth : now;
  }

  function buildForecast() {
    var n = fcState.months, start = fcStartMonth();
    var months = [];
    for (var i = 0; i < n; i++) months.push(addMonths(start, i));
    var firstDay = start + "-01";
    var last = months[n - 1];
    var lastDate = last + "-" + pad2(daysInMonth(parseInt(last.slice(0, 4), 10), parseInt(last.slice(5, 7), 10)));
    var rows = { income: [], expense: [] }, byId = {};
    state.recurring.forEach(function (r) {
      if (!r.active) return;
      var cells = months.map(function () { return { total: 0, occs: [], done: [] }; });
      recurringOccurrences(r, lastDate).forEach(function (o) {
        // Una scadenza già passata ma non ancora registrata pesa sul primo mese.
        var idx = o.date < firstDay ? 0 : months.indexOf(o.date.slice(0, 7));
        if (idx < 0) return;
        cells[idx].occs.push(o);
        if (!o.skipped) cells[idx].total += o.amount;
      });
      var row = { r: r, cells: cells };
      rows[recurringKind(r)].push(row);
      byId[r.id] = row;
    });
    // Movimenti già registrati, uno per uno; quelli nati da una ricorrente
    // vengono anche collegati alla sua riga (così il mese non appare "vuoto").
    var registered = { income: [], expense: [] };
    months.forEach(function (m, i) {
      incomesForMonth(m).forEach(function (e) { registered.income.push({ tx: e, kind: "income", idx: i }); });
      expensesForMonth(m).forEach(function (e) { registered.expense.push({ tx: e, kind: "expense", idx: i }); });
    });
    ["income", "expense"].forEach(function (k) {
      registered[k].sort(function (a, b) { return a.tx.date < b.tx.date ? -1 : a.tx.date > b.tx.date ? 1 : 0; });
      registered[k].forEach(function (x) {
        if (x.tx.recurringId && byId[x.tx.recurringId]) byId[x.tx.recurringId].cells[x.idx].done.push(x);
      });
    });
    // Si tengono le ricorrenti con almeno una scadenza prevista o già registrata nel periodo.
    ["income", "expense"].forEach(function (k) {
      rows[k] = rows[k].filter(function (row) { return row.cells.some(function (c) { return c.occs.length || c.done.length; }); });
      rows[k].sort(function (a, b) { return a.r.name.localeCompare(b.r.name, "it"); });
    });
    // Un movimento con data futura è "in programma" anche se già inserito.
    var today = todayISO();
    function sumRegistered(kind, scheduled) {
      return months.map(function (m, i) {
        return registered[kind].filter(function (x) { return x.idx === i && (x.tx.date > today) === scheduled; })
          .reduce(function (t, x) { return t + (Number(x.tx.amount) || 0); }, 0);
      });
    }
    var actualIncome = sumRegistered("income", false), actualExpense = sumRegistered("expense", false);
    var schedIncome = sumRegistered("income", true), schedExpense = sumRegistered("expense", true);
    var planIncome = [], planExpense = [], income = [], expense = [], net = [], running = [], balance = fcState.start;
    months.forEach(function (m, i) {
      var pin = 0, pout = 0;
      rows.income.forEach(function (row) { pin += row.cells[i].total; });
      rows.expense.forEach(function (row) { pout += row.cells[i].total; });
      pin += schedIncome[i]; pout += schedExpense[i];
      planIncome.push(pin); planExpense.push(pout);
      var inc = actualIncome[i] + pin, exp = actualExpense[i] + pout;
      income.push(inc); expense.push(exp); net.push(inc - exp);
      balance += inc - exp;
      running.push(balance);
    });
    return { months: months, rows: rows, byId: byId, registered: registered, actualIncome: actualIncome, actualExpense: actualExpense,
      schedIncome: schedIncome, schedExpense: schedExpense, planIncome: planIncome, planExpense: planExpense, today: today, income: income, expense: expense, net: net, running: running };
  }

  function fcToolbarHtml() {
    return '<div class="fc-toolbar">' +
      '<label class="fc-field">Orizzonte <select class="tx-select" id="fcMonths">' +
        FC_HORIZONS.map(function (n) { return '<option value="' + n + '"' + (n === fcState.months ? " selected" : "") + '>' + n + ' mesi</option>'; }).join("") +
      '</select></label>' +
      '<label class="fc-field">Saldo di partenza <span class="fc-eur">€</span>' +
        '<input type="text" class="fc-start" id="fcStart" inputmode="decimal" autocomplete="off" value="' + (fcState.start ? formatAmountInput(fcState.start) : "") + '" placeholder="0"></label>' +
      '<label class="fc-field fc-check-field"><input type="checkbox" id="fcShowReg"' + (fcState.showRegistered ? " checked" : "") + '> Elenca i movimenti effettuati</label>' +
      '<span class="fc-hint">Si basa sulle ricorrenti attive e sui movimenti già registrati. Tocca una scadenza per modificarla.</span>' +
      '</div>';
  }

  function fcCellHtml(row, i) {
    var c = row.cells[i];
    if (!c.occs.length) {
      if (c.done.length) {
        // Già registrata: l'importo è tra i movimenti registrati, qui resta la traccia.
        var sum = c.done.reduce(function (t, x) { return t + (Number(x.tx.amount) || 0); }, 0);
        return '<td class="fc-num fc-done"><button type="button" class="fc-cell" data-tx="' + escapeHtml(c.done[0].tx.id) + '" data-kind="' + c.done[0].kind + '"' +
          ' title="Già registrata" aria-label="' + escapeHtml(row.r.name + ", " + fcMonthLabel(fcLast.months[i]) + ": già registrata, " + formatMoney(sum)) + '">' +
          '<span class="fc-check" aria-hidden="true">✓</span>' + formatMoney(sum) + '</button></td>';
      }
      var prevHad = i > 0 && row.cells[i - 1].total > 0;
      return '<td class="fc-num fc-empty' + (prevHad ? " changed" : "") + '">—</td>';
    }
    var allSkipped = c.occs.every(function (o) { return o.skipped; });
    var overridden = c.occs.some(function (o) { return o.overridden && !o.skipped; });
    var prev = i > 0 ? row.cells[i - 1].total : null;
    var changed = prev !== null && Math.abs(c.total - prev) > 0.004;
    var shown = allSkipped
      ? '<span class="fc-skipped">' + formatMoney(c.occs[0].amount) + '</span>'
      : formatMoney(c.total);
    return '<td class="fc-num' + (changed ? " changed" : "") + '"><button type="button" class="fc-cell" data-r="' + escapeHtml(row.r.id) + '" data-i="' + i + '"' +
      ' aria-label="' + escapeHtml(row.r.name + ", " + fcMonthLabel(fcLast.months[i]) + ": " + (allSkipped ? "saltata" : formatMoney(c.total))) + '">' +
      shown + (c.occs.length > 1 ? '<span class="fc-mult">×' + c.occs.length + '</span>' : '') + (overridden ? '<span class="fc-dot" title="Importo modificato per questa scadenza"></span>' : '') + '</button></td>';
  }

  function forecastMatrixHtml(fc) {
    function sumRow(label, values, cls) {
      return '<tr class="fc-sum ' + (cls || "") + '"><th class="fc-name" scope="row">' + label + '</th>' +
        values.map(function (v) { return '<td class="fc-num num">' + v + '</td>'; }).join("") + '</tr>';
    }
    function itemRows(kind) {
      return fc.rows[kind].map(function (row) {
        var cat = catByslug(row.r.category);
        return '<tr><th class="fc-name" scope="row"><span class="cat-dot" style="background:' + safeColor(cat.color) + '"></span>' + escapeHtml(row.r.name) + '</th>' +
          fc.months.map(function (m, i) { return fcCellHtml(row, i); }).join("") + '</tr>';
      }).join("");
    }
    // Un movimento registrato per riga, nel suo mese.
    function registeredRows(kind, scheduled) {
      var items = fc.registered[kind].filter(function (x) { return (x.tx.date > fc.today) === scheduled; });
      if (!items.length) return scheduled ? "" : '<tr class="fc-actual"><th class="fc-name" scope="row">Nessun movimento effettuato</th>' + fc.months.map(function () { return '<td class="fc-num fc-empty"></td>'; }).join("") + '</tr>';
      return items.map(function (x) {
        var cat = catByslug(x.tx.category);
        var cells = fc.months.map(function (m, i) {
          return i === x.idx
            ? '<td class="fc-num"><button type="button" class="fc-cell" data-tx="' + escapeHtml(x.tx.id) + '" data-kind="' + kind + '">' + formatMoney(x.tx.amount) + '</button></td>'
            : '<td class="fc-num fc-empty"></td>';
        }).join("");
        return '<tr class="fc-reg"><th class="fc-name" scope="row" title="' + escapeHtml(x.tx.note || cat.name) + '">' +
          '<span class="fc-reg-date">' + escapeHtml(formatShortDate(x.tx.date)) + '</span>' +
          '<span class="cat-dot" style="background:' + safeColor(cat.color) + '"></span>' + escapeHtml(x.tx.note || cat.name) +
          (x.tx.recurringId ? '<span class="tx-badge">ricorrente</span>' : '') + '</th>' + cells + '</tr>';
      }).join("");
    }
    function actualRow(label, list) {
      return '<tr class="fc-actual"><th class="fc-name" scope="row">' + label + '</th>' +
        list.map(function (v) { return '<td class="fc-num num">' + (v > 0 ? formatMoney(v) : "—") + '</td>'; }).join("") + '</tr>';
    }
    function emptyRow(label) {
      return '<tr class="fc-actual"><th class="fc-name" scope="row">' + label + '</th>' + fc.months.map(function () { return '<td class="fc-num fc-empty"></td>'; }).join("") + '</tr>';
    }
    // In programma: scadenze delle ricorrenti + movimenti già inseriti con data futura.
    function plannedBlock(kind, scheduledTotals) {
      var scheduled = fcState.showRegistered ? registeredRows(kind, true)
        : scheduledTotals.some(function (v) { return v > 0; }) ? actualRow("Movimenti già inseriti", scheduledTotals) : "";
      return (fc.rows[kind].length || scheduled) ? itemRows(kind) + scheduled : emptyRow("Nessuna scadenza in programma");
    }
    function registeredBlock(kind, totals) {
      return fcState.showRegistered ? registeredRows(kind, false) : actualRow("Movimenti effettuati", totals);
    }
    var cols = fc.months.length + 1;
    function section(label) { return '<tr class="fc-section"><th class="fc-name" colspan="' + cols + '">' + label + '</th></tr>'; }
    function subsection(label) { return '<tr class="fc-subsection"><th class="fc-name" colspan="' + cols + '">' + label + '</th></tr>'; }
    function signed(v) { return '<span class="' + signClass(v) + '">' + signedMoney(v) + '</span>'; }
    function diff(a, b) { return a.map(function (v, i) { return v - b[i]; }); }
    return '<div class="card table-card"><div class="fc-scroll"><table class="fc-table"><thead><tr><th class="fc-name"></th>' +
      fc.months.map(function (m) { return '<th class="fc-num">' + fcMonthLabel(m) + '</th>'; }).join("") + '</tr></thead><tbody>' +
      section("In programma") +
      subsection("Entrate") + plannedBlock("income", fc.schedIncome) + sumRow("Totale entrate in programma", fc.planIncome.map(formatMoney)) +
      subsection("Uscite") + plannedBlock("expense", fc.schedExpense) + sumRow("Totale uscite in programma", fc.planExpense.map(formatMoney)) +
      sumRow("Saldo in programma", diff(fc.planIncome, fc.planExpense).map(signed), "fc-net") +
      section("Effettuate") +
      subsection("Entrate") + registeredBlock("income", fc.actualIncome) + sumRow("Totale entrate effettuate", fc.actualIncome.map(formatMoney)) +
      subsection("Uscite") + registeredBlock("expense", fc.actualExpense) + sumRow("Totale uscite effettuate", fc.actualExpense.map(formatMoney)) +
      sumRow("Saldo effettuato", diff(fc.actualIncome, fc.actualExpense).map(signed), "fc-net") +
      section("Totale del mese") +
      sumRow("Totale entrate", fc.income.map(formatMoney)) +
      sumRow("Totale uscite", fc.expense.map(formatMoney)) +
      sumRow("Saldo del mese", fc.net.map(signed), "fc-net") +
      sumRow("Saldo progressivo", fc.running.map(signed), "fc-running") +
      '</tbody></table></div></div>';
  }

  function forecastCardsHtml(fc) {
    return fc.months.map(function (m, i) {
      function lines(kind) {
        return fc.rows[kind].filter(function (row) { return row.cells[i].occs.length; }).map(function (row) {
          var c = row.cells[i], allSkipped = c.occs.every(function (o) { return o.skipped; });
          return '<button type="button" class="fc-line" data-r="' + escapeHtml(row.r.id) + '" data-i="' + i + '">' +
            '<span class="fc-line-name">' + escapeHtml(row.r.name) + (allSkipped ? " (saltata)" : "") + '</span>' +
            '<span class="num' + (allSkipped ? " fc-skipped" : "") + '">' + (kind === "income" ? "+" : "−") + formatMoney(allSkipped ? c.occs[0].amount : c.total) + '</span></button>';
        }).join("");
      }
      function registeredLines(kind, scheduled) {
        return fc.registered[kind].filter(function (x) { return x.idx === i && (x.tx.date > fc.today) === scheduled; }).map(function (x) {
          var cat = catByslug(x.tx.category);
          return '<button type="button" class="fc-line fc-reg-line" data-tx="' + escapeHtml(x.tx.id) + '" data-kind="' + kind + '">' +
            '<span class="fc-line-name"><span class="fc-reg-date">' + escapeHtml(formatShortDate(x.tx.date)) + '</span>' + escapeHtml(x.tx.note || cat.name) + '</span>' +
            '<span class="num">' + (kind === "income" ? "+" : "−") + formatMoney(x.tx.amount) + '</span></button>';
        }).join("");
      }
      var planIn = lines("income") + registeredLines("income", true), planOut = lines("expense") + registeredLines("expense", true);
      var regIn = registeredLines("income", false), regOut = registeredLines("expense", false);
      function sub(label, value) {
        return '<div class="fc-line static fc-sub"><span class="fc-line-name">' + label + '</span><span class="num ' + signClass(value) + '">' + signedMoney(value) + '</span></div>';
      }
      var planNet = fc.planIncome[i] - fc.planExpense[i], doneNet = fc.actualIncome[i] - fc.actualExpense[i];
      return '<details class="card fc-card"' + (i === 0 ? " open" : "") + '><summary><span class="fc-card-month">' + escapeHtml(capitalize(formatMonthLabel(m))) + '</span>' +
        '<span class="fc-card-net num ' + signClass(fc.net[i]) + '">' + signedMoney(fc.net[i]) + '</span></summary>' +
        '<div class="fc-card-body">' +
        sub("In programma", planNet) + (planIn || planOut ? planIn + planOut : '<div class="fc-line static"><span class="fc-line-name">Nessuna scadenza</span></div>') +
        sub("Effettuate", doneNet) + (regIn || regOut ? regIn + regOut : '<div class="fc-line static"><span class="fc-line-name">Nessun movimento</span></div>') +
        '<div class="fc-line static total fc-totals"><span class="fc-line-name">Entrate</span><span class="num">' + formatMoney(fc.income[i]) + '</span></div>' +
        '<div class="fc-line static total"><span class="fc-line-name">Uscite</span><span class="num">' + formatMoney(fc.expense[i]) + '</span></div>' +
        '<div class="fc-line static total"><span class="fc-line-name">Saldo progressivo</span><span class="num ' + signClass(fc.running[i]) + '">' + signedMoney(fc.running[i]) + '</span></div></div></details>';
    }).join("");
  }

  // Saldo progressivo mese per mese; i punti sotto zero sono in evidenza.
  function renderForecastChart(box, fc) {
    var n = fc.months.length;
    var W = Math.max(300, Math.floor(box.clientWidth)), H = 240;
    var padL = 56, padR = 14, padT = 14, padB = 28;
    var innerW = W - padL - padR, innerH = H - padT - padB;
    var lo = Math.min.apply(null, fc.running.concat([0])), hi = Math.max.apply(null, fc.running.concat([0]));
    var step = niceScale(Math.max(hi - lo, 1), 4).step;
    var top = Math.ceil(hi / step - 1e-9) * step, bottom = Math.floor(lo / step + 1e-9) * step;
    if (top === bottom) top = bottom + step;
    function xAt(i) { return n === 1 ? padL + innerW / 2 : padL + i / (n - 1) * innerW; }
    function yAt(v) { return padT + (top - v) / (top - bottom) * innerH; }
    var out = "";
    for (var v = bottom; v <= top + 1e-9; v += step) {
      var gy = yAt(v).toFixed(1);
      out += '<line x1="' + padL + '" x2="' + (W - padR) + '" y1="' + gy + '" y2="' + gy + '" stroke="' + (Math.abs(v) < 1e-9 ? "var(--baseline)" : "var(--gridline)") + '"/>' +
        '<text x="' + (padL - 8) + '" y="' + (Number(gy) + 3.5) + '" text-anchor="end" class="chart-axis">' + (v < 0 ? "−" : "") + compactMoney(Math.abs(v)) + '</text>';
    }
    var every = n > 16 ? 3 : n > 9 ? 2 : 1;
    fc.months.forEach(function (m, i) {
      if (i % every === 0) out += '<text x="' + xAt(i).toFixed(1) + '" y="' + (H - 8) + '" text-anchor="middle" class="chart-axis">' + fcMonthLabel(m) + '</text>';
    });
    var path = fc.running.map(function (v, i) { return (i ? "L" : "M") + xAt(i).toFixed(1) + "," + yAt(v).toFixed(1); }).join(" ");
    out += '<path d="' + path + '" fill="none" stroke="var(--accent)" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>';
    out += '<line class="chart-guide" y1="' + padT + '" y2="' + (padT + innerH) + '" stroke="var(--baseline)" visibility="hidden"/>';
    var slot = innerW / Math.max(n - 1, 1);
    fc.months.forEach(function (m, i) {
      var neg = fc.running[i] < 0;
      out += '<circle cx="' + xAt(i).toFixed(1) + '" cy="' + yAt(fc.running[i]).toFixed(1) + '" r="4" fill="' + (neg ? "var(--critical)" : "var(--accent)") + '" stroke="var(--surface)" stroke-width="2"/>';
      var tip = capitalize(formatMonthLabel(m)) + "|Entrate: " + formatMoney(fc.income[i]) + "|Uscite: " + formatMoney(fc.expense[i]) +
        "|Saldo del mese: " + signedMoney(fc.net[i]) + "|Progressivo: " + signedMoney(fc.running[i]);
      out += '<rect x="' + Math.max(padL, xAt(i) - slot / 2).toFixed(1) + '" y="' + padT + '" width="' + slot.toFixed(1) + '" height="' + innerH + '" fill="transparent" data-gx="' + xAt(i).toFixed(1) + '" data-tip="' + escapeHtml(tip) + '"/>';
    });
    var firstNeg = fc.months.filter(function (m, i) { return fc.running[i] < 0; })[0];
    box.innerHTML = '<svg width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="' +
      escapeHtml("Saldo progressivo previsto: " + fc.months.map(function (m, i) { return fcMonthLabel(m) + " " + signedMoney(fc.running[i]); }).join(", ") +
        (firstNeg ? ". Va sotto zero da " + fcMonthLabel(firstNeg) : "")) + '">' + out + '</svg>';
    wireChartTips(box);
  }

  function renderForecast() {
    var el = document.getElementById("view-forecast");
    // Mentre si scrive il saldo di partenza non si ridisegna (si perderebbe il testo).
    var active = document.activeElement;
    if (active && active.id === "fcStart" && el.contains(active)) return;
    var wide = isWide();
    fcLast = buildForecast();
    var html = (wide ? "" : '<button type="button" class="link-btn fc-back" id="fcBack">← Ricorrenti</button>') + fcToolbarHtml();
    if (!state.recurring.some(function (r) { return r.active; })) {
      html += emptyStateHtml("Nessuna ricorrente attiva: la previsione si costruisce da lì.", "Vai alle ricorrenti", "fcGoRecurring");
    } else if (wide) {
      html += '<section class="card panel fc-chart-panel"><div class="panel-head"><h4>Saldo progressivo</h4>' +
        '<div class="trend-legend"><span class="trend-legend-item"><span class="line-key"></span>Saldo</span><span class="trend-legend-item"><span class="dot expense"></span>Sotto zero</span></div></div>' +
        '<div class="chart-box" id="fcChart"></div></section>' + forecastMatrixHtml(fcLast);
    } else {
      html += forecastCardsHtml(fcLast);
    }
    el.innerHTML = html;

    var chart = document.getElementById("fcChart");
    if (chart) renderForecastChart(chart, fcLast);
    document.getElementById("fcShowReg").addEventListener("change", function (e) { fcState.showRegistered = e.target.checked; renderForecast(); });
    document.getElementById("fcMonths").addEventListener("change", function (e) { fcState.months = parseInt(e.target.value, 10); renderForecast(); });
    document.getElementById("fcStart").addEventListener("change", function (e) {
      var v = parseSignedAmount(e.target.value);
      if (isNaN(v)) { showToast("Inserisci un importo valido."); e.target.value = fcState.start ? formatAmountInput(fcState.start) : ""; return; }
      fcState.start = Math.round(v * 100) / 100;
      try { localStorage.setItem("savvy.fcStart", String(fcState.start)); } catch (err) { /* non essenziale */ }
      renderForecast();
    });
    var back = document.getElementById("fcBack");
    if (back) back.addEventListener("click", function () { setView("recurring"); });
    var goRec = document.getElementById("fcGoRecurring");
    if (goRec) goRec.addEventListener("click", function () { setView("recurring"); });
    el.querySelectorAll("[data-tx]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var kind = btn.dataset.kind;
        var tx = (kind === "income" ? state.incomes : state.expenses).filter(function (x) { return x.id === btn.dataset.tx; })[0];
        if (tx) openTransactionDetail(tx, kind);
      });
    });
    el.querySelectorAll(".fc-cell[data-r], .fc-line[data-r]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var row = fcLast.byId[btn.dataset.r];
        if (!row) return;
        var occs = row.cells[parseInt(btn.dataset.i, 10)].occs;
        if (occs.length === 1) openOccurrenceSheet(row.r, occs[0].date);
        else if (occs.length > 1) openOccurrenceList(row.r, occs);
      });
    });
  }

  /* ============================= CSV: ESPORTA / IMPORTA ============================= */
  // Formato pensato per Excel in italiano: separatore ";", virgola decimale,
  // UTF-8 con BOM. In importazione si accettano anche "," e tab come
  // separatori, date gg/mm/aaaa e importi con segno.
  var CSV_HEADER = ["Data", "Tipo", "Categoria", "Importo", "Nota"];
  var CSV_MAX_ROWS = 5000, CSV_MAX_BYTES = 5 * 1024 * 1024, CSV_BATCH = 400;
  var CSV_COLUMNS = {
    date:     ["data", "date", "giorno"],
    type:     ["tipo", "type", "tipologia"],
    category: ["categoria", "category"],
    amount:   ["importo", "amount", "valore", "totale"],
    note:     ["nota", "note", "descrizione", "description", "causale", "dettaglio"]
  };

  function csvCell(v) {
    var s = String(v == null ? "" : v);
    // Una cella che inizia con = + - @ verrebbe eseguita come formula da Excel.
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return /[";\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  function csvUnprotect(s) { return /^'[=+\-@\t\r]/.test(s) ? s.slice(1) : s; }

  function exportTransactionsCsv(rows) {
    var lines = [CSV_HEADER.join(";")];
    rows.forEach(function (e) {
      lines.push([
        e.date,
        e._kind === "income" ? "Entrata" : "Spesa",
        catByslug(e.category).name,
        (Number(e.amount) || 0).toFixed(2).replace(".", ","),
        e.note || ""
      ].map(csvCell).join(";"));
    });
    var blob = new Blob(["﻿" + lines.join("\r\n") + "\r\n"], { type: "text/csv;charset=utf-8" });
    var a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "savvy-movimenti-" + todayISO() + ".csv";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
    showToast(rows.length + (rows.length === 1 ? " movimento esportato" : " movimenti esportati"));
  }

  // Parser CSV con campi tra virgolette (anche con separatori e a capo dentro).
  function parseCsv(text) {
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    // Il separatore è il più frequente nella prima riga, fuori dalle virgolette.
    var counts = { ";": 0, ",": 0, "\t": 0 }, q = false;
    for (var k = 0; k < text.length; k++) {
      var ch = text[k];
      if (ch === '"') q = !q;
      else if (!q && (ch === "\n" || ch === "\r")) break;
      else if (!q && counts[ch] !== undefined) counts[ch]++;
    }
    var delim = counts[";"] >= counts[","] && counts[";"] >= counts["\t"] ? ";" : counts[","] >= counts["\t"] ? "," : "\t";

    var rows = [], row = [], field = "", inQuotes = false;
    for (var i = 0; i < text.length; i++) {
      var c = text[i];
      if (inQuotes) {
        if (c === '"') {
          if (text[i + 1] === '"') { field += '"'; i++; } else inQuotes = false;
        } else field += c;
      } else if (c === '"' && field === "") {
        inQuotes = true;
      } else if (c === delim) {
        row.push(field); field = "";
      } else if (c === "\n" || c === "\r") {
        if (c === "\r" && text[i + 1] === "\n") i++;
        row.push(field); rows.push(row); row = []; field = "";
      } else field += c;
    }
    if (field !== "" || row.length) { row.push(field); rows.push(row); }
    return rows.filter(function (r) { return r.length > 1 || (r[0] || "").trim() !== ""; });
  }

  function parseCsvDate(s) {
    s = String(s || "").trim();
    var y, mo, d, m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s].*)?$/.exec(s);
    if (m) { y = +m[1]; mo = +m[2]; d = +m[3]; }
    else {
      m = /^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{4})$/.exec(s);
      if (!m) return null;
      d = +m[1]; mo = +m[2]; y = +m[3];
    }
    var dt = new Date(y, mo - 1, d);
    if (y < 1900 || y > 2200 || dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return null;
    return y + "-" + pad2(mo) + "-" + pad2(d);
  }
  function parseCsvKind(s) {
    var n = normalizeText(s).trim();
    if (/^(entrat|income|ricav|accredit|in$)/.test(n)) return "income";
    if (/^(spes|uscit|expense|addebit|out$)/.test(n)) return "expense";
    return null;
  }
  function parseCsvAmount(s) {
    var t = String(s || "").trim();
    var negative = /^[-−]/.test(t) || /^\(.*\)$/.test(t);
    t = t.replace(/^[-−+(]+|\)$/g, "");
    // "1,234.50" (formato anglosassone): l'ultimo separatore è il punto.
    if (t.indexOf(",") !== -1 && t.lastIndexOf(".") > t.lastIndexOf(",")) t = t.replace(/,/g, "");
    var v = parseAmount(t);
    if (isNaN(v) || v <= 0) return null;
    return { value: Math.round(v * 100) / 100, negative: negative };
  }
  // Una categoria del file è nota (per nome o identificativo) oppure va creata.
  function resolveCsvCategory(kind, name) {
    var n = normalizeText(name).trim();
    if (!n) return { slug: kind === "income" ? "altro-entrata" : "altro" };
    var hit = getCategories(kind).filter(function (c) {
      return normalizeText(c.name) === n || c.slug === n || c.slug === slugify(name);
    })[0];
    return hit ? { slug: hit.slug } : { create: name.trim().slice(0, 30) };
  }

  // → { fatal } oppure { rows, errors, newCategories }.
  function analyzeCsv(text) {
    var table = parseCsv(text);
    if (table.length < 2) return { fatal: "Il file non contiene movimenti." };
    var head = table[0].map(function (h) { return normalizeText(h).trim(); });
    var col = {};
    Object.keys(CSV_COLUMNS).forEach(function (key) {
      var idx = head.findIndex(function (h) { return CSV_COLUMNS[key].indexOf(h) !== -1; });
      if (idx !== -1) col[key] = idx;
    });
    if (col.date === undefined || col.amount === undefined) {
      return { fatal: "Intestazioni non riconosciute: servono almeno le colonne «Data» e «Importo» (poi «Tipo», «Categoria» e «Nota»)." };
    }
    if (table.length - 1 > CSV_MAX_ROWS) return { fatal: "Il file ha troppe righe (massimo " + CSV_MAX_ROWS + ")." };

    function cell(r, key) { return col[key] === undefined ? "" : String(r[col[key]] || "").trim(); }
    var rows = [], errors = [];
    for (var i = 1; i < table.length; i++) {
      var r = table[i], line = i + 1;
      var date = parseCsvDate(cell(r, "date"));
      if (!date) { errors.push("Riga " + line + ": data non valida"); continue; }
      var amt = parseCsvAmount(cell(r, "amount"));
      if (!amt) { errors.push("Riga " + line + ": importo non valido"); continue; }
      var kind;
      if (col.type === undefined) kind = amt.negative ? "expense" : "income";
      else {
        kind = parseCsvKind(cell(r, "type"));
        if (!kind) { errors.push("Riga " + line + ": tipo non riconosciuto (usa Spesa o Entrata)"); continue; }
      }
      var catName = csvUnprotect(cell(r, "category"));
      var resolved = resolveCsvCategory(kind, catName);
      rows.push({
        kind: kind, date: date, amount: amt.value, negative: amt.negative,
        note: csvUnprotect(cell(r, "note")).slice(0, 120),
        slug: resolved.slug || null, create: resolved.create || null
      });
    }
    // Senza colonna «Tipo» il segno distingue spese ed entrate: se sono tutti
    // positivi non c'è modo di sapere cosa siano, e indovinare sbaglierebbe.
    if (col.type === undefined && rows.length && !rows.some(function (x) { return x.negative; })) {
      return { fatal: "Manca la colonna «Tipo» (Spesa/Entrata): senza, servono importi negativi per le spese." };
    }
    var seen = {}, newCategories = [];
    rows.forEach(function (x) {
      if (!x.create) return;
      var key = x.kind + "|" + normalizeText(x.create);
      if (!seen[key]) { seen[key] = true; newCategories.push(x.create); }
    });
    return { rows: rows, errors: errors, newCategories: newCategories };
  }

  function txKey(kind, date, amount, slug, note) {
    return [kind, date, Math.round((Number(amount) || 0) * 100), slug, String(note || "").trim()].join("|");
  }
  // Segna come duplicati i movimenti del file già presenti (stessa data,
  // importo, categoria e nota). Chi ha due movimenti identici nello stesso
  // giorno non ne perde nessuno: ogni esistente "copre" una sola riga.
  function markDuplicates(rows) {
    var dates = rows.map(function (r) { return r.date; }).sort();
    var from = dates[0], to = dates[dates.length - 1];
    var fetches = ["expenses", "incomes"].map(function (name) {
      return getDocs(query(userCollection(name), where("date", ">=", from), where("date", "<=", to)))
        .then(function (snap) { return snap.docs.map(function (d) { return Object.assign({ id: d.id }, d.data()); }); });
    });
    return Promise.all(fetches).catch(function () {
      // Senza rete si ripiega sui movimenti già in memoria.
      return [state.expenses, state.incomes];
    }).then(function (lists) {
      var counts = {};
      lists.forEach(function (list, idx) {
        var kind = idx === 0 ? "expense" : "income";
        list.forEach(function (e) {
          var key = txKey(kind, e.date, e.amount, e.category, e.note);
          counts[key] = (counts[key] || 0) + 1;
        });
      });
      rows.forEach(function (r) {
        r.dup = false;
        if (!r.slug) return; // categoria nuova: non può esserci già
        var key = txKey(r.kind, r.date, r.amount, r.slug, r.note);
        if (counts[key] > 0) { counts[key]--; r.dup = true; }
      });
    });
  }

  function openImportPicker() {
    var input = document.createElement("input");
    input.type = "file";
    input.accept = ".csv,.txt,text/csv,text/plain";
    input.addEventListener("change", function () {
      var file = input.files && input.files[0];
      if (!file) return;
      if (file.size > CSV_MAX_BYTES) { showToast("File troppo grande (massimo 5 MB)."); return; }
      var reader = new FileReader();
      reader.onerror = function () { showToast("Impossibile leggere il file."); };
      reader.onload = function () {
        // Excel in italiano salva spesso in Windows-1252 invece che in UTF-8.
        var text;
        try { text = new TextDecoder("utf-8", { fatal: true }).decode(reader.result); }
        catch (e) { text = new TextDecoder("windows-1252").decode(reader.result); }
        startImport(file.name, text);
      };
      reader.readAsArrayBuffer(file);
    });
    input.click();
  }

  function importMessageSheet(title, message) {
    openSheet('<h3>' + escapeHtml(title) + '</h3><p class="import-note">' + escapeHtml(message) + '</p>' +
      '<button type="button" class="btn-ghost" id="importCloseBtn">Chiudi</button>');
    document.getElementById("importCloseBtn").addEventListener("click", closeSheet);
  }

  function startImport(fileName, text) {
    var analysis = analyzeCsv(text);
    if (analysis.fatal) { importMessageSheet("Importazione non possibile", analysis.fatal); return; }
    if (!analysis.rows.length) {
      importMessageSheet("Nessun movimento da importare", analysis.errors.length ? analysis.errors.slice(0, 3).join(". ") + "." : "Il file non contiene righe valide.");
      return;
    }
    openSheet('<h3>Importa movimenti</h3><p class="import-note">Analisi del file in corso…</p>');
    markDuplicates(analysis.rows).then(function () {
      if (sheetOverlay.hidden) return; // chiuso nel frattempo
      showImportPreview(fileName, analysis);
    });
  }

  function showImportPreview(fileName, analysis) {
    var fresh = analysis.rows.filter(function (r) { return !r.dup; });
    var skipped = analysis.rows.length - fresh.length;
    var income = 0, expense = 0;
    fresh.forEach(function (r) { if (r.kind === "income") income += r.amount; else expense += r.amount; });
    function row(label, value, cls) { return '<div class="detail-row"><span>' + label + '</span><span class="' + (cls || "") + '">' + value + '</span></div>'; }
    var errorsHtml = "";
    if (analysis.errors.length) {
      errorsHtml = '<ul class="import-errors">' + analysis.errors.slice(0, 4).map(function (m) { return "<li>" + escapeHtml(m) + "</li>"; }).join("") +
        (analysis.errors.length > 4 ? "<li>…e altre " + (analysis.errors.length - 4) + "</li>" : "") + '</ul>';
    }
    openSheet('<h3>Importa movimenti</h3><p class="import-note">' + escapeHtml(fileName) + '</p>' +
      row("Da importare", String(fresh.length)) +
      (fresh.length ? row("Entrate", "+" + formatMoney(income)) + row("Uscite", formatMoney(expense)) : "") +
      (skipped ? row("Già presenti (saltati)", String(skipped)) : "") +
      (analysis.errors.length ? row("Righe non valide (saltate)", String(analysis.errors.length), "negative") : "") +
      errorsHtml +
      (analysis.newCategories.length ? '<p class="import-note">Verranno create le categorie: ' + escapeHtml(analysis.newCategories.join(", ")) + '.</p>' : "") +
      '<div style="margin-top:18px; display:flex; flex-direction:column; gap:10px">' +
      '<button type="button" class="btn-primary" id="importConfirmBtn" style="margin-top:0"' + (fresh.length ? "" : " disabled") + '>Importa ' + fresh.length + (fresh.length === 1 ? " movimento" : " movimenti") + '</button>' +
      '<button type="button" class="btn-ghost" id="importCancelBtn">Annulla</button></div>');
    document.getElementById("importCancelBtn").addEventListener("click", closeSheet);
    document.getElementById("importConfirmBtn").addEventListener("click", function () {
      this.disabled = true;
      this.textContent = "Importazione in corso…";
      commitImport(fresh);
    });
  }

  function commitImport(rows) {
    // Prima le categorie mancanti, una per nome (e tipo).
    var created = {};
    rows.forEach(function (r) {
      if (!r.create) return;
      var key = r.kind + "|" + normalizeText(r.create);
      if (!created[key]) {
        var slug = uniqueCategorySlug(r.create), color = randomCategoryColor();
        state.customCategories.push({ slug: slug, name: r.create, color: color, kind: r.kind, custom: true });
        dbAddCategory(slug, r.create, color, r.kind);
        created[key] = slug;
      }
      r.slug = created[key];
    });
    // Se il file arriva prima della finestra caricata, la si allarga.
    var earliest = rows.reduce(function (m, r) { return r.date < m ? r.date : m; }, rows[0].date).slice(0, 7);
    if (loadedFromMonth && earliest < loadedFromMonth) subscribeTransactions(earliest);

    var now = new Date().toISOString();
    var writes = [];
    for (var i = 0; i < rows.length; i += CSV_BATCH) {
      var batch = writeBatch(dbFs);
      rows.slice(i, i + CSV_BATCH).forEach(function (r) {
        batch.set(doc(userCollection(txCollectionName(r.kind))), {
          amount: r.amount, category: r.slug, date: r.date, note: r.note, recurringId: null, createdAt: now
        });
      });
      writes.push(batch.commit());
    }
    var label = rows.length + (rows.length === 1 ? " movimento" : " movimenti");
    // Offline le scritture restano in coda e partono al ritorno della rete:
    // non si può aspettarle.
    if (!navigator.onLine) {
      closeSheet();
      showToast(label + " in coda: verranno importati quando torni online.");
      return;
    }
    Promise.all(writes).then(function () {
      closeSheet();
      showToast(label + " importati");
    }, function () {
      closeSheet();
      showToast("Importazione non riuscita: controlla la connessione.");
    });
  }

  /* ============================= PWA: SERVICE WORKER ============================= */
  var isLocalDev = ["localhost", "127.0.0.1"].indexOf(location.hostname) !== -1;
  if ("serviceWorker" in navigator && !isLocalDev) {
    window.addEventListener("load", function () {
      navigator.serviceWorker.register("./sw.js").catch(function () { /* non-fatal */ });
    });
  }

  // Al cambio di tema i colori delle categorie cambiano, e con loro il
  // colore di testo leggibile calcolato in readableTextOn.
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", renderCurrentView);

  /* ============================= INIT ============================= */
  updateMonthLabel();
  setView("home");
  updateStatusBanner();
})();
