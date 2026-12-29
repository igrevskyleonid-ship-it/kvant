(function () {
  "use strict";

  var Data = window.HeatingData;
  var Proto = Data;
  var errorText = Data.errorText;
  var $ = function (id) { return document.getElementById(id); };
  var DEFAULTS = {
    url: "wss://srv2.clusterfly.ru:9994",
    username: "user_fb77d4da",
    telemetryTopic: "user_fb77d4da/w/data",
    controlTopic: "user_fb77d4da/w/ctrl",
  };
  var LS = {
    conn: "heating.conn.v2",
    profile: "heating.profile.v2",
    telemetry: "heating.telemetry.v2",
  };
  var ESP_CLIENT_ID = "Kvant_Toilet";
  var STALE_MS = 30000;
  var PROFILE_FIELDS = ["L-day", "L-night", "R-day", "R-night", "A-day", "A-night"];
  var BOILER_STAGE_NAMES = ["0.7 кВт", "1.3 кВт"];

  // Control string order is day:night for L, R and A, then P and C.
  var PROFILES = [
    { id: "off", name: "Выключен", command: "L5:5 R5:5 A5:10 P- C-",
      profile: { L: { day: 5, night: 5 }, R: { day: 5, night: 5 }, A: { day: 5, night: 10 }, P: false, C: false } },
    { id: "winter", name: "Зима", command: "L10:20 R10:20 A5:10 P- C-",
      profile: { L: { day: 10, night: 20 }, R: { day: 10, night: 20 }, A: { day: 5, night: 10 }, P: false, C: false } },
    { id: "soon", name: "Скоро буду", command: "L5:60 R5:60 A5:10 P- C-",
      profile: { L: { day: 5, night: 60 }, R: { day: 5, night: 60 }, A: { day: 5, night: 10 }, P: false, C: false } },
    { id: "eco", name: "Экономный", command: "L50:60 R5:60 A5:10 P+ C-",
      profile: { L: { day: 50, night: 60 }, R: { day: 5, night: 60 }, A: { day: 5, night: 10 }, P: true, C: false } },
    { id: "normal", name: "Обычный", command: "L60:65 R5:60 A5:10 P+ C+",
      profile: { L: { day: 60, night: 65 }, R: { day: 5, night: 60 }, A: { day: 5, night: 10 }, P: true, C: true } },
    { id: "power", name: "Мощный", command: "L60:65 R60:65 A5:10 P+ C+",
      profile: { L: { day: 60, night: 65 }, R: { day: 60, night: 65 }, A: { day: 5, night: 10 }, P: true, C: true } },
  ];

  var state = {
    conn: null,
    savedConn: false,
    client: null,
    status: "unconfigured",
    lastError: "",
    telemetry: null,
    telemetryRaw: "",
    telemetryAt: 0,
    parseError: "",
    savedProfile: null,
    profileTouched: false,
    sending: false,
    toastTimer: null,
  };

  // ---------- Storage ----------
  function storageGet(key) {
    try { return window.localStorage.getItem(key); } catch (error) { return null; }
  }
  function storageSet(key, value) {
    try { window.localStorage.setItem(key, value); return true; } catch (error) { return false; }
  }
  function storageRemove(key) {
    try { window.localStorage.removeItem(key); } catch (error) {}
  }
  function readJson(key) {
    var raw = storageGet(key);
    if (!raw) return null;
    try { return JSON.parse(raw); } catch (error) { return null; }
  }
  function randomClientId() {
    var bytes = new Uint8Array(3);
    if (window.crypto && window.crypto.getRandomValues) window.crypto.getRandomValues(bytes);
    else for (var i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
    var hex = Array.prototype.map.call(bytes, function (b) { return ("0" + b.toString(16)).slice(-2); }).join("");
    return "Kvant_Phone_" + hex;
  }
  function freshConn() {
    return {
      url: DEFAULTS.url,
      username: DEFAULTS.username,
      password: "",
      telemetryTopic: DEFAULTS.telemetryTopic,
      controlTopic: DEFAULTS.controlTopic,
      clientId: randomClientId(),
    };
  }
  function loadConn() {
    var stored = readJson(LS.conn);
    if (!stored || typeof stored !== "object" || !stored.password) {
      return { conn: freshConn(), saved: false };
    }
    return { conn: {
      url: stored.url || DEFAULTS.url,
      username: stored.username || DEFAULTS.username,
      password: stored.password,
      telemetryTopic: stored.telemetryTopic || DEFAULTS.telemetryTopic,
      controlTopic: stored.controlTopic || DEFAULTS.controlTopic,
      clientId: stored.clientId || randomClientId(),
    }, saved: true };
  }
  function saveConn(conn) {
    return storageSet(LS.conn, JSON.stringify(conn));
  }

  // ---------- Formatting helpers ----------
  function fmt(value) {
    if (value == null || !isFinite(value)) return "—";
    return String(value);
  }
  function ago(ms) {
    var sec = Math.max(0, Math.floor(ms / 1000));
    if (sec < 5) return "только что";
    if (sec < 60) return sec + " с назад";
    var min = Math.floor(sec / 60);
    if (min < 60) return min + " мин назад";
    var hours = Math.floor(min / 60);
    if (hours < 24) return hours + " ч назад";
    return Math.floor(hours / 24) + " дн назад";
  }
  function plural(n, one, few, many) {
    var mod10 = n % 10, mod100 = n % 100;
    if (mod10 === 1 && mod100 !== 11) return one;
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
    return many;
  }
  // ---------- Connection UI ----------
  function renderConnUi() {
    var pill = $("connPill");
    var text = $("connText");
    var notice = $("connNotice");
    var noticeText = $("noticeText");
    var kind = "idle";
    var label = "Не подключено";
    var noticeMessage = "";

    if (state.status === "connected") {
      kind = "ok";
      label = "В сети";
    } else if (state.status === "connecting" || state.status === "reconnecting") {
      kind = "wait";
      label = "Подключение…";
      noticeMessage = "Подключаемся к брокеру…";
    } else if (state.status === "offline") {
      kind = "bad";
      label = "Нет связи";
      noticeMessage = "Связь с брокером потеряна. " + (state.telemetryAt ? "Показаны последние полученные данные." : "Ждём восстановления соединения.");
    } else if (state.status === "error") {
      kind = "bad";
      label = "Ошибка";
      noticeMessage = errorText(state.lastError) || "Ошибка подключения.";
    } else {
      noticeMessage = "Введите пароль брокера, чтобы получать показания.";
    }

    pill.dataset.kind = kind;
    text.textContent = label;
    updateStaleUi();

    if (state.status === "connected") {
      notice.hidden = true;
    } else {
      notice.hidden = false;
      noticeText.textContent = noticeMessage;
    }
    renderDiag();

    if ($("connDialog").open) {
      var errorBox = $("connError");
      if (state.status === "error" && state.lastError) {
        errorBox.hidden = false;
        errorBox.textContent = errorText(state.lastError);
      }
    }
    refreshProfileControls();
  }

  function connectionReady() {
    return state.status === "connected" && !!state.client;
  }

  function telemetryIsStale(now) {
    return state.status === "connected" && (!state.telemetryAt || now - state.telemetryAt > STALE_MS);
  }

  function updateStaleUi() {
    var pill = $("connPill");
    if (!pill) return;
    var stale = telemetryIsStale(Date.now());
    pill.dataset.stale = stale ? "true" : "false";
    if (state.status === "connected" && stale) {
      pill.title = state.telemetryAt
        ? "Данные устарели: последние получены " + ago(Date.now() - state.telemetryAt)
        : "Данные ещё не получены";
    } else {
      pill.title = "Настройки подключения";
    }
  }

  function renderDiag() {
    if (!$("diagStatus")) return;
    var statusText = "Не подключено";
    if (state.status === "connected") statusText = "В сети";
    else if (state.status === "connecting" || state.status === "reconnecting") statusText = "Подключение…";
    else if (state.status === "offline") statusText = "Нет связи";
    else if (state.status === "error") statusText = "Ошибка: " + (errorText(state.lastError) || "Ошибка подключения.");
    $("diagStatus").textContent = statusText;
    $("diagUpdated").textContent = state.telemetryAt ? ago(Date.now() - state.telemetryAt) : "ещё не было";
    $("diagRaw").textContent = state.parseError
      ? (state.parseRaw || "Строка не распознана: " + state.parseError)
      : (state.telemetryRaw || "Строка телеметрии ещё не получена.");
  }

  function setStatus(status) {
    state.status = status;
    renderConnUi();
  }

  // ---------- MQTT ----------
  function disconnect() {
    var client = state.client;
    state.client = null;
    if (client && typeof client.end === "function") client.end();
  }

  function connect() {
    disconnect();
    var conn = state.conn;
    if (!conn.password) {
      setStatus("unconfigured");
      return;
    }
    setStatus("connecting");
    try {
      state.client = Data.connectMqtt(conn, {
        onStatus: function (status) {
          if (status === "connected") state.lastError = "";
          setStatus(status);
        },
        onError: function (message) {
          state.lastError = message;
          setStatus("error");
        },
        onTelemetry: function (raw) {
          handleTelemetry(raw);
        },
      });
    } catch (error) {
      state.lastError = errorText(error);
      setStatus("error");
    }
  }

  // ---------- Telemetry ----------
  function handleTelemetry(raw) {
    var parsed = Proto.parseTelemetry(raw);
    if (!parsed.ok) {
      state.parseError = parsed.error;
      state.parseRaw = String(raw);
      updateParseNotice();
      renderDiag();
      return;
    }
    state.telemetry = parsed.data;
    state.telemetryRaw = String(raw).trim();
    state.telemetryAt = Date.now();
    state.parseError = "";
    state.parseRaw = "";
    updateParseNotice();
    storageSet(LS.telemetry, JSON.stringify({ raw: state.telemetryRaw, at: state.telemetryAt }));
    renderTelemetry();
    renderDiag();
    tickAge();
  }

  function updateParseNotice() {
    var notice = $("parseNotice");
    if (!state.parseError) {
      notice.hidden = true;
      return;
    }
    notice.hidden = false;
    $("parseNoticeText").textContent = "Не удалось разобрать телеметрию: " + state.parseError + ". Строка: " + (state.parseRaw || "").slice(0, 180);
  }

  function stateMeta(symbol, type) {
    if (symbol === "+") {
      if (type === "C") return { text: "Работает", kind: "on" };
      if (type === "P") return { text: "Работает", kind: "on" };
      return { text: "Работает", kind: "on" };
    }
    if (symbol === "x") {
      if (type === "C") return { text: "Запрещена", kind: "blocked" };
      return { text: "Запрещён", kind: "blocked" };
    }
    if (symbol === "-") {
      if (type === "C") return { text: "Выключена", kind: "off" };
      return { text: "Выключен", kind: "off" };
    }
    return { text: "нет данных", kind: "none" };
  }
  function setChip(id, meta) {
    var el = $(id);
    var label = el.querySelector(".stage-label");
    if (label) label.textContent = meta.text;
    else el.textContent = meta.text;
    el.dataset.kind = meta.kind;
    el.dataset.state = meta.kind;
  }
  function setText(id, text) { $(id).textContent = text; }
  function indicatorState(symbol) {
    if (symbol === "+") return "on";
    if (symbol === "x") return "blocked";
    if (symbol === "-") return "off";
    return "none";
  }
  function setIndicator(id, symbol) {
    var el = $(id);
    if (el) el.dataset.state = indicatorState(symbol);
  }
  function setTempUnit(id, hasError) {
    var unit = $(id);
    unit.textContent = hasError ? "Е" : "°C";
    unit.classList.toggle("error-unit", !!hasError);
    unit.title = hasError ? "Ошибка датчика температуры" : "";
  }

  function renderTelemetry() {
    var d = state.telemetry;
    if (!d) return;

    ["L", "R"].forEach(function (key) {
      var b = d[key];
      setText(key + "-temp", fmt(b.temp));
      setText(key + "-target", fmt(b.setpoint));
      setTempUnit(key + "-unit", b.tempError);
      setText("home-" + key + "-temp", fmt(b.temp));
      setText("home-" + key + "-target", fmt(b.setpoint));
      setTempUnit("home-" + key + "-unit", b.tempError);
      setIndicator("home-" + key + "-ind-0", b.stages[0]);
      setIndicator("home-" + key + "-ind-1", b.stages[1]);
      setChip(key + "-stage-0", {
        text: BOILER_STAGE_NAMES[0], kind: b.stages[0] === "+" ? "on" : b.stages[0] === "x" ? "blocked" : "off",
      });
      setChip(key + "-stage-1", {
        text: BOILER_STAGE_NAMES[1], kind: b.stages[1] === "+" ? "on" : b.stages[1] === "x" ? "blocked" : "off",
      });
    });

    setChip("P-state", stateMeta(d.P.state, "P"));
    setText("P-actual", fmt(d.P.actual));
    setText("P-low", fmt(d.P.low));
    setText("P-high", fmt(d.P.high));
    setText("home-P-actual", fmt(d.P.actual));
    setText("home-P-low", fmt(d.P.low));
    setText("home-P-high", fmt(d.P.high));
    setIndicator("home-P-ind", d.P.state);

    setChip("C-state", stateMeta(d.C.state, "C"));
    setText("C-work", fmt(d.C.workSec));
    setText("C-period", fmt(d.C.periodMin));
    setIndicator("home-C-ind", d.C.state);

    setChip("A-state", stateMeta(d.A.state, "A"));
    setText("A-temp", fmt(d.A.temp));
    setText("A-target", fmt(d.A.setpoint));
    setTempUnit("A-unit", d.A.tempError);
    setIndicator("home-A-ind", d.A.state);
  }

  function tickAge() {
    updateStaleUi();
    var el = $("updatedAt");
    if (!state.telemetryAt) {
      el.textContent = state.status === "connected" ? "Подключено. Ждём телеметрию…" : "Данные ещё не получены";
      el.dataset.stale = "false";
      renderDiag();
      return;
    }
    var ms = Date.now() - state.telemetryAt;
    var stale = ms > STALE_MS;
    var time = new Date(state.telemetryAt).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    el.textContent = "Данные: " + ago(ms) + " · " + time + (stale ? " · устарели" : "");
    el.dataset.stale = stale ? "true" : "false";
  }

  // ---------- Profile editor ----------
  function profileFromSaved() {
    var p = state.savedProfile;
    if (!p) return null;
    var check = Proto.validateProfile(p);
    if (!check.ok) return null;
    return Proto.cloneProfile(p);
  }

  function sliderFor(name) {
    return $("profileForm").elements[name];
  }

  function paintSlider(slider, value) {
    if (!slider) return;
    var min = Number(slider.min);
    var max = Number(slider.max);
    var pct = max === min ? 0 : ((Number(value) - min) / (max - min)) * 100;
    slider.style.setProperty("--fill", Math.max(0, Math.min(100, pct)) + "%");
  }

  function snapSliderValue(slider, value) {
    var min = Number(slider.min);
    var max = Number(slider.max);
    var step = Number(slider.step);
    var n = Number(value);
    if (!isFinite(n)) return min;
    var k = Math.round((n - min) / step);
    if (!isFinite(k)) k = 0;
    return Math.min(max, Math.max(min, min + k * step));
  }

  function syncField(name) {
    var input = $("profileForm").elements[name];
    if (!input) return;
    var n = Number(input.value);
    var output = $("out-" + name);
    if (output) output.textContent = n + "°";
    paintSlider(input, n);
  }

  function syncAllSliders() {
    PROFILE_FIELDS.forEach(syncField);
  }

  function setSliderValue(name, value, normalize) {
    var input = $("profileForm").elements[name];
    var n = normalize ? snapSliderValue(input, value) : Number(value);
    input.value = String(n);
    syncField(name);
  }

  function applyProfileToForm(p, allPermissions) {
    PROFILE_FIELDS.forEach(function (name) {
      var parts = name.split("-");
      setSliderValue(name, p[parts[0]][parts[1]], true);
    });
    var form = $("profileForm");
    if (allPermissions !== false) {
      form.querySelector('input[name="P-perm"]').checked = !p.P;
      form.querySelector('input[name="C-perm"]').checked = !p.C;
    }
  }

  function fillProfileForm() {
    var form = $("profileForm");
    form.reset();
    var p = profileFromSaved();
    if (p) {
      applyProfileToForm(p, true);
    } else {
      PROFILE_FIELDS.forEach(function (name) {
        var input = form.elements[name];
        input.value = input.min;
        syncField(name);
      });
    }
  }

  function readProfileDraft() {
    var form = $("profileForm");
    var pBlock = form.querySelector('input[name="P-perm"]');
    var cBlock = form.querySelector('input[name="C-perm"]');
    if (!pBlock || !cBlock) return null;
    var values = {};
    PROFILE_FIELDS.forEach(function (name) {
      values[name] = Number(form.elements[name].value);
    });
    return {
      L: { day: values["L-day"], night: values["L-night"] },
      R: { day: values["R-day"], night: values["R-night"] },
      A: { day: values["A-day"], night: values["A-night"] },
      P: !pBlock.checked,
      C: !cBlock.checked,
    };
  }

  function matchingPreset(draft) {
    if (!draft) return "";
    var encoded = Proto.encodeControl(draft);
    for (var i = 0; i < PROFILES.length; i += 1) {
      if (PROFILES[i].command === encoded) return PROFILES[i].id;
    }
    return "";
  }

  function presetById(id) {
    for (var i = 0; i < PROFILES.length; i += 1) {
      if (PROFILES[i].id === id) return PROFILES[i];
    }
    return null;
  }

  function savedProfileName() {
    var saved = state.savedProfile;
    if (!saved) return "Профиль не выбран";
    var id = matchingPreset(saved);
    return id ? presetById(id).name : "Ручной выбор";
  }

  function renderProfileLabels() {
    var id = state.savedProfile ? matchingPreset(state.savedProfile) : "";
    $("homeProfileName").textContent = savedProfileName();
    var select = $("profileSelect");
    if (!select) return;
    var custom = select.querySelector('option[value="custom"]');
    if (custom) custom.hidden = !(state.savedProfile && !id);
    select.value = state.savedProfile ? (id || "custom") : "";
  }

  function refreshProfileControls() {
    var select = $("profileSelect");
    if (select) select.disabled = state.sending || !connectionReady();
    refreshProfileForm();
  }

  function markPresetActive(draft) {
    var active = matchingPreset(draft);
    document.querySelectorAll("#profilePresets .preset").forEach(function (button) {
      button.setAttribute("aria-pressed", button.dataset.preset === active ? "true" : "false");
    });
  }

  function setProfileMessage(text, kind) {
    var message = $("profileSendMessage");
    if (text) {
      message.hidden = false;
      message.dataset.kind = kind || "error";
      message.textContent = text;
    } else {
      message.hidden = true;
      message.dataset.kind = "";
    }
  }

  function refreshProfileForm() {
    if (!$("profileDialog").open) return;
    var draft = readProfileDraft();
    var button = $("profileSendBtn");
    var connected = connectionReady();
    var mayApply = !!state.savedProfile || state.profileTouched;
    markPresetActive(draft);
    button.disabled = !(draft && connected && mayApply) || state.sending;
    button.textContent = state.sending ? "Отправка…" : "Применить";
  }

  function openProfileDialog() {
    if (state.sending) return;
    state.profileTouched = false;
    fillProfileForm();
    setProfileMessage("");
    $("profileDialog").showModal();
    refreshProfileForm();
    var body = document.querySelector("#profileDialog .sheet-body");
    if (body) body.scrollTop = 0;
  }

  function applyPreset(id) {
    var preset = null;
    for (var i = 0; i < PROFILES.length; i += 1) if (PROFILES[i].id === id) preset = PROFILES[i];
    if (!preset) return;
    applyProfileToForm(preset.profile, true);
    state.profileTouched = true;
    setProfileMessage("");
    refreshProfileForm();
  }

  // Sends a full control string and remembers the profile on success. Used
  // both by the gear dialog and by the profile dropdown on the water page.
  function publishDraft(draft, handlers) {
    if (state.sending) return;
    var onSuccess = handlers && handlers.onSuccess;
    var onFailure = handlers && handlers.onFailure;
    if (!draft) {
      if (onFailure) onFailure("Нет данных профиля");
      return;
    }
    if (!connectionReady()) {
      if (onFailure) onFailure("Нет связи с брокером");
      return;
    }
    var payload;
    try { payload = Proto.encodeControl(draft); }
    catch (error) {
      if (onFailure) onFailure(error.message);
      return;
    }

    state.sending = true;
    setProfileMessage("");
    refreshProfileControls();
    var done = false;
    var timer = null;
    var finish = function (problem) {
      if (done) return;
      done = true;
      if (timer) window.clearTimeout(timer);
      state.sending = false;
      if (problem) {
        refreshProfileControls();
        if (onFailure) onFailure("Не удалось отправить: " + problem);
        else showToast("Не удалось отправить: " + problem);
        return;
      }
      state.savedProfile = Proto.cloneProfile(draft);
      state.savedProfile.sentAt = Date.now();
      state.savedProfile.sentString = payload;
      storageSet(LS.profile, JSON.stringify(state.savedProfile));
      renderProfileLabels();
      refreshProfileControls();
      if (onSuccess) onSuccess();
    };
    timer = window.setTimeout(function () { finish("брокер не подтвердил отправку"); }, 8000);
    try {
      state.client.publish(state.conn.controlTopic, payload, { qos: 1, retain: false }, function (error) {
        finish(error ? errorText(error) : "");
      });
    } catch (error) {
      finish(errorText(error));
    }
  }

  function sendProfile() {
    if (state.sending) return;
    var draft = readProfileDraft();
    state.profileTouched = true;
    if (!draft) { refreshProfileForm(); return; }
    if (!connectionReady()) {
      setProfileMessage("Нет связи с брокером");
      refreshProfileForm();
      return;
    }
    publishDraft(draft, {
      onSuccess: function () {
        $("profileDialog").close();
        refreshProfileControls();
        showToast("Отправлено");
      },
      onFailure: function (message) {
        setProfileMessage(message);
        refreshProfileForm();
      },
    });
  }

  // Choosing a profile in the dropdown applies it immediately, without the
  // gear dialog. On failure the dropdown returns to the remembered profile.
  function applyProfileFromSelect() {
    var select = $("profileSelect");
    if (!select) return;
    var preset = presetById(select.value);
    if (!preset) { renderProfileLabels(); return; }
    if (state.sending) { renderProfileLabels(); return; }
    if (!connectionReady()) {
      renderProfileLabels();
      showToast("Нет связи с брокером");
      return;
    }
    publishDraft(preset.profile, {
      onSuccess: function () { showToast("Отправлено"); },
      onFailure: function (message) {
        renderProfileLabels();
        showToast(message);
      },
    });
  }

  // ---------- Toast ----------
  function showToast(text) {
    var toast = $("toast");
    toast.textContent = text;
    toast.hidden = false;
    window.clearTimeout(state.toastTimer);
    state.toastTimer = window.setTimeout(function () { toast.hidden = true; }, 5200);
  }

  // ---------- Install prompt ----------
  var installPromptEvent = null;
  function refreshThemeColor() {
    var old = document.querySelector('meta[name="theme-color"]');
    if (!old || !old.parentNode) return;
    var meta = document.createElement("meta");
    meta.name = "theme-color";
    meta.content = "#110d0a";
    old.parentNode.replaceChild(meta, old);
  }
  function initInstallPrompt() {
    var notice = $("installNotice");
    if (!notice) return;
    var standalone = window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true;
    if (standalone) return;
    window.addEventListener("beforeinstallprompt", function (event) {
      event.preventDefault();
      installPromptEvent = event;
      notice.hidden = false;
    });
    $("installBtn").addEventListener("click", function () {
      var event = installPromptEvent;
      installPromptEvent = null;
      notice.hidden = true;
      if (!event || typeof event.prompt !== "function") return;
      event.prompt();
      if (event.userChoice && typeof event.userChoice.then === "function") {
        event.userChoice.then(function () {});
      }
    });
    window.addEventListener("appinstalled", function () {
      installPromptEvent = null;
      notice.hidden = true;
    });
  }

  // ---------- Connection dialog ----------
  function openConnDialog() {
    var c = state.conn;
    $("inpPassword").value = c.password || "";
    $("inpUrl").value = c.url || DEFAULTS.url;
    $("inpUsername").value = c.username || DEFAULTS.username;
    $("inpDataTopic").value = c.telemetryTopic || DEFAULTS.telemetryTopic;
    $("inpCtrlTopic").value = c.controlTopic || DEFAULTS.controlTopic;
    $("inpClientId").value = c.clientId || randomClientId();
    $("forgetBtn").hidden = !state.savedConn;
    var errorBox = $("connError");
    if (state.status === "error" && state.lastError) {
      errorBox.hidden = false;
      errorBox.textContent = state.lastError;
    } else {
      errorBox.hidden = true;
    }
    $("connSave").disabled = false;
    $("connDialog").showModal();
    $("connDialog").focus();
  }

  function submitConn() {
    var conn = {
      url: $("inpUrl").value.trim(),
      username: $("inpUsername").value.trim(),
      password: $("inpPassword").value,
      telemetryTopic: $("inpDataTopic").value.trim(),
      controlTopic: $("inpCtrlTopic").value.trim(),
      clientId: $("inpClientId").value.trim(),
    };
    var errorBox = $("connError");
    var message = "";
    if (!conn.password) message = "Введите пароль брокера.";
    else if (!/^wss?:\/\//i.test(conn.url)) message = "Адрес должен начинаться с wss:// (например, wss://srv2.clusterfly.ru:9994).";
    else if (window.location.protocol === "https:" && !/^wss:\/\//i.test(conn.url)) message = "На HTTPS-странице брокер доступен только по wss://.";
    else if (!conn.username) message = "Укажите логин брокера.";
    else if (!conn.telemetryTopic || !conn.controlTopic) message = "Укажите оба топика — телеметрии и управления.";
    else if (conn.telemetryTopic === conn.controlTopic) message = "Топики телеметрии и управления должны различаться.";
    else if (!conn.clientId) message = "Укажите ID устройства (Client ID).";
    else if (conn.clientId === ESP_CLIENT_ID) message = "Нельзя использовать ID ESP32 Kvant_Toilet — устройство отключит микроконтроллер от брокера.";

    if (message) {
      errorBox.hidden = false;
      errorBox.textContent = message;
      return;
    }
    try {
      var parsed = new URL(conn.url);
      if (!parsed.hostname) throw new Error("bad host");
    } catch (error) {
      errorBox.hidden = false;
      errorBox.textContent = "Адрес WebSocket записан с ошибкой.";
      return;
    }
    if (!saveConn(conn)) {
      errorBox.hidden = false;
      errorBox.textContent = "Браузер не разрешил сохранить настройки. Проверьте, что сайт открыт не в приватном режиме.";
      return;
    }
    state.conn = conn;
    state.savedConn = true;
    $("connDialog").close();
    renderDiag();
    connect();
  }

  // ---------- Views ----------
  function viewFromLocation() {
    return window.location.hash === "#/water" ? "water" : "home";
  }

  function setView(view) {
    var water = view === "water";
    $("homeView").hidden = water;
    $("waterView").hidden = !water;
    $("homeBrand").hidden = water;
    $("waterHeading").hidden = !water;
    $("app").dataset.view = view;
    document.title = water ? "Водоснабжение — Квант" : "Квант";
    window.scrollTo(0, 0);
    renderProfileLabels();
    refreshProfileControls();
    updateStaleUi();
  }

  function openWater() {
    if (viewFromLocation() === "water") return;
    window.history.pushState({ kvantView: "water", fromHome: true }, "", "#/water");
    setView("water");
  }

  function goHomeBack() {
    if (window.history.state && window.history.state.fromHome === true) {
      window.history.back();
      return;
    }
    window.history.replaceState({ kvantView: "home", fromHome: false }, "", "#/");
    setView("home");
  }

  function syncViewFromLocation() {
    var view = viewFromLocation();
    var stateValue = window.history.state;
    if (!stateValue || stateValue.kvantView !== view) {
      window.history.replaceState(
        { kvantView: view, fromHome: false },
        "",
        window.location.pathname + window.location.search + (view === "water" ? "#/water" : "#/")
      );
    }
    setView(view);
  }

  // ---------- Init ----------
  function restore() {
    var loaded = loadConn();
    state.conn = loaded.conn;
    state.savedConn = loaded.saved;

    var savedProfile = readJson(LS.profile);
    if (savedProfile && Proto.validateProfile(savedProfile).ok) {
      state.savedProfile = savedProfile;
    }

    var savedTelemetry = readJson(LS.telemetry);
    if (savedTelemetry && savedTelemetry.raw) {
      var parsed = Proto.parseTelemetry(savedTelemetry.raw);
      if (parsed.ok) {
        state.telemetry = parsed.data;
        state.telemetryRaw = savedTelemetry.raw;
        state.telemetryAt = Number(savedTelemetry.at) || 0;
      }
    }
  }

  function bind() {
    $("connPill").addEventListener("click", openConnDialog);
    $("noticeBtn").addEventListener("click", openConnDialog);
    $("openWaterBtn").addEventListener("click", openWater);
    $("backBtn").addEventListener("click", goHomeBack);
    $("openProfileBtn").addEventListener("click", openProfileDialog);
    $("profileSelect").addEventListener("change", applyProfileFromSelect);
    window.addEventListener("popstate", syncViewFromLocation);
    window.addEventListener("hashchange", syncViewFromLocation);

    $("connForm").addEventListener("submit", function (event) {
      event.preventDefault();
      submitConn();
    });
    $("forgetBtn").addEventListener("click", function () {
      if (!window.confirm("Забыть пароль и отключиться на этом устройстве?")) return;
      storageRemove(LS.conn);
      disconnect();
      state.conn = freshConn();
      state.savedConn = false;
      state.lastError = "";
      $("connDialog").close();
      setStatus("unconfigured");
      renderDiag();
      showToast("Сохранённый пароль удалён.");
    });

    $("profileForm").addEventListener("input", function (event) {
      var target = event.target;
      if (target.classList.contains("temp-slider")) {
        syncField(target.name);
      }
      state.profileTouched = true;
      setProfileMessage("");
      refreshProfileForm();
    });
    $("profileForm").addEventListener("change", function () {
      state.profileTouched = true;
      setProfileMessage("");
      refreshProfileForm();
    });
    $("profilePresets").addEventListener("click", function (event) {
      var button = event.target.closest(".preset");
      if (!button) return;
      applyPreset(button.dataset.preset);
    });
    $("profileForm").addEventListener("submit", function (event) {
      event.preventDefault();
      sendProfile();
    });
    $("profileDialog").addEventListener("cancel", function (event) {
      if (state.sending) event.preventDefault();
    });

    document.querySelectorAll("dialog").forEach(function (dialog) {
      dialog.addEventListener("click", function (event) {
        if (event.target !== dialog) return;
        if (dialog.id === "profileDialog" && state.sending) return;
        dialog.close();
      });
      dialog.querySelectorAll("[data-close]").forEach(function (button) {
        button.addEventListener("click", function () {
          if (dialog.id === "profileDialog" && state.sending) return;
          dialog.close();
        });
      });
    });

    document.addEventListener("visibilitychange", function () {
        if (!document.hidden && state.savedConn && state.client && state.status !== "connected") {
          if (typeof state.client.reconnect === "function") state.client.reconnect();
        }
    });
  }

  restore();
  bind();
  syncViewFromLocation();
  initInstallPrompt();
  refreshThemeColor();
  window.addEventListener("pageshow", refreshThemeColor);
  if (state.telemetry) renderTelemetry();
  updateParseNotice();
  renderDiag();
  renderConnUi();
  tickAge();
  window.setInterval(tickAge, 1000);

  if (!state.savedConn) {
    window.setTimeout(function () { if (!state.savedConn) openConnDialog(); }, 350);
  } else {
    connect();
  }

  if ("serviceWorker" in navigator) {
    window.addEventListener("load", function () {
      navigator.serviceWorker.register("./sw.js", { scope: "./", updateViaCache: "none" }).catch(function (error) {
        console.warn("Service worker:", error);
      });
    });
  }

  // Small hook for local UI tests. Publishing still goes through mqtt.js.
  window.__heatingDebug = {
    protocol: Proto,
    injectTelemetry: function (raw) { handleTelemetry(raw); },
    setStatusForTest: function (status) { setStatus(status); },
    openProfileForTest: openProfileDialog,
    openWaterForTest: openWater,
    goHomeForTest: goHomeBack,
    tickForTest: tickAge,
    renderProfileLabels: renderProfileLabels,
    profiles: PROFILES,
    state: state,
  };
})();
