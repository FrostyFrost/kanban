/* Смоук-тест напоминаний: гоняем app.js в vm с DOM-заглушками (без браузера/jsdom). */
"use strict";
const fs = require("fs");
const vm = require("vm");
const { webcrypto } = require("crypto");

function mkEl(seedClasses = []) {
  const set = new Set(seedClasses);
  const el = {
    value: "", innerHTML: "", textContent: "", disabled: false, title: "",
    draggable: false, checked: false, dataset: {}, style: {}, children: [],
    classList: {
      add: (c) => set.add(c),
      remove: (c) => set.delete(c),
      contains: (c) => set.has(c),
      toggle: (c, force) => {
        const want = force === undefined ? !set.has(c) : !!force;
        want ? set.add(c) : set.delete(c);
        return want;
      },
    },
    _classes: set,
    addEventListener() {}, removeEventListener() {},
    appendChild(c) { this.children.push(c); return c; },
    querySelector() { return mkEl(); },
    querySelectorAll() { return []; },
    focus() {}, blur() {}, click() {},
    closest() { return null; },
    setAttribute() {}, getAttribute() { return null; },
  };
  return el;
}

const registry = new Map(); // "#id" → el (с состоянием classList)
function getEl(sel) {
  if (!registry.has(sel)) {
    const seed = /#(modal|settings-modal|recur-done-modal|reminder-modal|reminder-block|recur-fields)/.test(sel) ? ["hidden"] : [];
    registry.set(sel, mkEl(seed));
  }
  return registry.get(sel);
}

const listeners = {};
const documentStub = {
  querySelector: (sel) => getEl(sel),
  querySelectorAll: () => [],
  getElementById: (id) => getEl("#" + id),
  createElement: () => mkEl(),
  addEventListener: (ev, fn) => { (listeners[ev] = listeners[ev] || []).push(fn); },
  activeElement: null,
};
const store = new Map();
const sandbox = {
  document: documentStub,
  window: {},
  console,
  setTimeout, clearTimeout,
  localStorage: {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  },
  indexedDB: { open() { throw new Error("no idb in tests"); } },
  crypto: webcrypto,
  fetch: async () => { throw new TypeError("network off"); },
  process,
};
sandbox.window.document = documentStub;
sandbox.__registry = registry; // доступен тесту внутри vm как __registry
sandbox.globalThis = sandbox;

const src = fs.readFileSync(__dirname + "/app.js", "utf8");
const ctx = vm.createContext(sandbox);
vm.runInContext(src, ctx, { filename: "app.js" });

// эмулируем DOMContentLoaded → init()
(async () => {
  for (const fn of listeners["DOMContentLoaded"] || []) await fn();
  await new Promise((r) => setTimeout(r, 50)); // дать autoCheckRemote упасть в catch

  const out = await vm.runInContext(`(async () => {
    const results = [];
    const check = (name, cond) => results.push((cond ? "ok   " : "FAIL ") + name);
    const today = todayISO();
    const in3 = (() => { const d = new Date(); d.setDate(d.getDate() + 3); return isoLocal(d); })();

    // --- normalizeTask: новые поля
    let t = normalizeTask({ id: "a", text: "X", status: "waiting", reminder: "2026-01-05", reminderAck: 1 });
    check("normalize: reminder kept, ack coerced to bool", t.reminder === "2026-01-05" && t.reminderAck === true);
    t = normalizeTask({ id: "b", text: "Y", reminder: "bad-date", reminderAck: "yes" });
    check("normalize: invalid reminder stripped, ack truthy→true", t.reminder === "" && t.reminderAck === true);
    t = normalizeTask({ id: "c", text: "Z" });
    check("normalize: old row gets defaults reminder=''/ack=false", t.reminder === "" && t.reminderAck === false);

    // --- JSONL round-trip
    const line = JSON.stringify({ id: "r1", text: "Позвонить", status: "waiting", due: "", tags: [], notes: "", reminder: today, reminderAck: false, created: "2026-12-01", updated: "2026-12-01T10:00:00.000Z" });
    const parsed = parseJSONL(line + "\\n");
    check("jsonl: parse reminder fields", parsed.tasks.length === 1 && parsed.tasks[0].reminder === today);
    check("jsonl: serialize keeps reminder", JSON.parse(serializeJSONL(parsed.tasks).trim()).reminder === today);

    // --- isReminderDue матрица
    const mk = (o) => normalizeTask(Object.assign({ id: genId(), text: "T", status: "waiting", reminder: "" }, o));
    const tToday = mk({ reminder: today });
    const tPast  = mk({ reminder: "2020-01-01" });
    const tFut   = mk({ reminder: in3 });
    const tAck   = mk({ reminder: today, reminderAck: true });
    const tDoing = mk({ reminder: today, status: "doing" });
    const tNone  = mk();
    const tHid   = mk({ reminder: today, hidden: true });
    tasks = [tToday, tPast, tFut, tAck, tDoing, tNone, tHid];
    check("due: today fires", isReminderDue(tToday));
    check("due: overdue (2020) fires", isReminderDue(tPast));
    check("not due: future / acked / doing / no-reminder", !isReminderDue(tFut) && !isReminderDue(tAck) && !isReminderDue(tDoing) && !isReminderDue(tNone));
    check("pendingReminders: hidden excluded", pendingReminders().length === 2);

    // --- попап при загрузке
    els.reminderModal.classList.add("hidden");
    showReminderPopupIfNeeded();
    check("popup: shown when pending", !els.reminderModal.classList.contains("hidden"));
    const listHtml = els.reminderList.innerHTML;
    check("popup: 2 rows", (listHtml.match(/class="reminder-item"/g) || []).length === 2);
    check("popup: button + overdue mark", listHtml.includes("Уведомили") && listHtml.includes("просрочено"));

    // --- ack по одной
    const updBefore = tToday.updated;
    ackReminder(tToday.id);
    check("ack: flag set", tToday.reminderAck === true);
    check("ack: updated bumped", tToday.updated !== updBefore);
    check("ack: modal still open while 1 pending", !els.reminderModal.classList.contains("hidden"));
    check("ack: row removed from modal", !els.reminderList.innerHTML.includes(tToday.id));

    // --- ack всех
    ackAllReminders();
    check("ackAll: past acked, none pending", tPast.reminderAck === true && pendingReminders().length === 0);
    check("ackAll: modal auto-closed", els.reminderModal.classList.contains("hidden"));
    els.reminderModal.classList.add("hidden");
    showReminderPopupIfNeeded();
    check("popup: nothing shown when all acked", els.reminderModal.classList.contains("hidden"));

    // --- ack попал в localStorage (состояние переживёт перезагрузку)
    const ls = JSON.parse(localStorage.getItem("kanban.tasks"));
    check("persist: acked task saved to localStorage", ls.tasks.find((x) => x.id === tToday.id).reminderAck === true);

    // --- merge: ack с другого компьютера (свежее updated) побеждает
    const local  = mk({ id: "m1", reminder: "2026-12-01", updated: "2026-12-01T10:00:00.000Z" });
    const remote = mk({ id: "m1", reminder: "2026-12-01", reminderAck: true, updated: "2026-12-02T10:00:00.000Z" });
    const m = mergeTasks([local], [remote], [], []);
    check("merge: remote ack wins", m.tasks.find((x) => x.id === "m1").reminderAck === true);
    const m2 = mergeTasks([mk({ id: "m2", reminder: "2026-12-01", reminderAck: true, updated: "2026-12-03T10:00:00.000Z" })],
                          [mk({ id: "m2", reminder: "2026-12-01", reminderAck: false, updated: "2026-12-01T10:00:00.000Z" })], [], []);
    check("merge: local ack wins over stale remote", m2.tasks.find((x) => x.id === "m2").reminderAck === true);

    // --- HTML карточки
    const htmlDue = taskCardHtml(tToday2 = mk({ reminder: "2020-05-05" }));
    check("card: due row + date input + button", htmlDue.includes("task-reminder-due") && htmlDue.includes("reminder-input") && htmlDue.includes("Уведомили"));
    const htmlAck = taskCardHtml(mk({ reminder: "2020-05-05", reminderAck: true }));
    check("card: acked → no button, check-mark", !htmlAck.includes("Уведомили") && htmlAck.includes("reminder-ok"));
    const htmlFut = taskCardHtml(mk({ reminder: in3 }));
    check("card: future reminder → row without glow/button", htmlFut.includes("reminder-input") && !htmlFut.includes("Уведомили") && !htmlFut.includes("task-reminder-due"));
    const htmlDoing = taskCardHtml(mk({ reminder: "2020-05-05", status: "doing" }));
    check("card: non-waiting → no reminder row", !htmlDoing.includes("task-reminder"));
    const htmlWait = taskCardHtml(mk({ status: "waiting" }));
    const htmlDone = taskCardHtml(mk({ status: "done" }));
    const htmlTodo = taskCardHtml(mk({ status: "todo" }));
    check("card: hide button on waiting and done, not on todo", htmlWait.includes("Скрыть") && htmlDone.includes("Скрыть") && !htmlTodo.includes("Скрыть"));

    // --- смена даты снимает ack (через прямой путь как в обработчике input change)
    const t2 = mk({ reminder: "2020-01-01", reminderAck: true });
    t2.reminder = in3; t2.reminderAck = false;
    check("date change: re-arms reminder", isReminderDue(t2) === false && t2.reminderAck === false);

    // --- reveal: назревшее напоминание вскрывает скрытую карточку
    const hDue = mk({ reminder: "2020-01-01", hidden: true });
    const hAck = mk({ reminder: "2020-01-01", hidden: true, reminderAck: true });
    const hFut = mk({ reminder: in3, hidden: true });
    const hNorem = mk({ hidden: true });
    tasks = [hDue, hAck, hFut, hNorem];
    const changed = revealRemindedTasks();
    check("reveal: overdue hidden card un-hidden", changed && hDue.hidden === false);
    check("reveal: acked hidden stays hidden", hAck.hidden === true);
    check("reveal: future hidden stays hidden", hFut.hidden === true);
    check("reveal: no-reminder hidden stays hidden", hNorem.hidden === true);
    const ls2 = JSON.parse(localStorage.getItem("kanban.tasks"));
    check("reveal: persisted to localStorage", ls2.tasks.find((x) => x.id === hDue.id).hidden === false);
    // popup вызывается после reveal → вскрывшаяся карточка в окне
    els.reminderModal.classList.add("hidden");
    showReminderPopupIfNeeded();
    check("reveal: surfaced card in popup", els.reminderList.innerHTML.includes(hDue.id));
    tasks = [];

    // --- тумблер шапки: вид переключается, флаг не меняется
    const vw1 = mk({ status: "waiting", hidden: true });
    const vw2 = mk({ status: "waiting", hidden: false });
    const vd1 = mk({ status: "done", hidden: true });
    tasks = [vw1, vw2, vd1];
    showHidden = false;
    check("board: hidden items not shown by default", boardItems("waiting").length === 1 && boardItems("done").length === 0);
    toggleHiddenView();
    check("toggle on: hidden shown in both buckets, flag intact", boardItems("waiting").length === 2 && boardItems("done").length === 1 && vw1.hidden === true && vd1.hidden === true);
    check("indicator: btn active", __registry.get("#btn-show-hidden").classList.contains("btn-active") === true);
    const hidUpd = vw1.updated;
    toggleHiddenView();
    check("toggle off: hidden again, flag and updated untouched", boardItems("waiting").length === 1 && vw1.hidden === true && vw1.updated === hidUpd);
    // карточка, видимая через тумблер, получает кнопку «Показать» (снятие флага)
    toggleHiddenView();
    const htmlHidden = taskCardHtml(vw1);
    check("hidden card: «Показать» button instead of «Скрыть»", htmlHidden.includes(">Показать</button>") && !htmlHidden.includes(">Скрыть</button>"));
    const htmlVisible = taskCardHtml(vw2);
    check("visible card: «Скрыть» button", htmlVisible.includes(">Скрыть</button>") && !htmlVisible.includes(">Показать</button>"));
    unhideTaskCard(vw1.id);
    check("unhideTaskCard: flag cleared", vw1.hidden === false && vw1.updated !== hidUpd);
    tasks = [];
    showHidden = false;
    updateHiddenIndicator();
    check("indicator: count zero → disabled", __registry.get("#btn-show-hidden").disabled === true);

    // --- теги: русские названия в UI, ключи в данных
    const nt = normalizeTags("Работа, семья, ИНСТИТУТ, моя-тега, Работа");
    check("tags: RU labels → keys, custom kept, dedup", JSON.stringify(nt) === JSON.stringify(["work", "family", "school", "моя-тега"]));
    check("tags: ru lowercase also maps", normalizeTags("работа") [0] === "work" && normalizeTags("прочее")[0] === "other");
    check("tags: unknown passthrough", normalizeTags("Дача")[0] === "дача");
    const tagged = mk({ tags: ["work", "дача"] });
    tasks = [tagged];
    openModal(tagged.id);
    check("modal: input shows RU labels", __registry.get("#task-tags").value === "Работа, дача");
    check("modal: datalist RU only", __registry.get("#known-tags").innerHTML.includes('value="Работа"') && __registry.get("#known-tags").innerHTML.includes('value="дача"') && !__registry.get("#known-tags").innerHTML.includes('value="work"'));
    closeModal();
    check("pill: RU capitalized", tagPill("work").includes("Работа") && tagPill("дача").includes("дача"));
    tasks = [];

    return results;
  })()`, ctx);

  let fails = 0;
  for (const r of out) { if (r.startsWith("FAIL")) fails++; console.log(r); }
  console.log(fails ? `\n${fails} FAILED` : `\nALL ${out.length} PASS`);
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error("HARNESS ERROR:", e); process.exit(2); });
