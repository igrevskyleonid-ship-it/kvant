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
  var CONFIG_FILE = "./config.ini";
  var LS = {
    conn: "heating.conn.v2",
    profile: "heating.profile.v2",
    telemetry: "heating.telemetry.v2",
    circulation: "heating.circulation.v1",
    pumpRange: "heating.pumprange.v1",
    switches: "heating.switches.v1",
  };
  var ESP_CLIENT_ID = "Kvant_Toilet";
  var STALE_MS = 30000;
  var PROFILE_FIELDS = ["L-day", "L-night", "R-day", "R-night", "A-day", "A-night"];
  var PERMISSION_FIELDS = ["A-perm", "L-stage-0", "L-stage-1", "R-stage-0", "R-stage-1"];
  var PERMISSION_KEYS = { "A-perm": "A", "L-stage-0": "L0", "L-stage-1": "L1", "R-stage-0": "R0", "R-stage-1": "R1" };
  var BOILER_STAGE_NAMES = ["0.7 кВт", "1.3 кВт"];
  var CIRC_PERIOD_VALUES = [5, 10, 30, 60, 90, 120];
  var CIRC_TIME_MIN = 0;
  var CIRC_TIME_MAX = 24;
  var CIRC_TIME_ORIGIN = 3;
  var CIRC_TIME_DEFAULT_START = 3;
  var CIRC_TIME_DEFAULT_END = 20;
  var PUMP_MIN = 2.2;
  var PUMP_MAX = 5.0;
  var PUMP_STEP = 0.1;

  // Emergency defaults: used only if config.ini cannot be loaded or parsed.
  // Normal values come from the [broker] and [water.profile.*] sections of config.ini.
  var FALLBACK_PROFILES = [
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
  var PROFILES = FALLBACK_PROFILES;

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
    circulation: { periodMin: 5, startIndex: CIRC_TIME_DEFAULT_START, endIndex: CIRC_TIME_DEFAULT_END },
    pumpRange: { low: 2.5, high: 4.5 },
    permissions: { A: true, L0: true, L1: true, R0: true, R1: true },
    configError: "",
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

  // ---------- config.ini ----------
  function parseIni(text) {
    var sections = {};
    var order = [];
    var current = null;
    var lines = String(text == null ? "" : text).replace(/^\uFEFF/, "").split(/\r?\n/);
    for (var i = 0; i < lines.length; i += 1) {
      var line = lines[i].trim();
      if (!line || line.charAt(0) === ";" || line.charAt(0) === "#") continue;
      if (line.charAt(0) === "[" && line.charAt(line.length - 1) === "]") {
        current = line.slice(1, -1).trim();
        if (!sections[current]) {
          sections[current] = {};
          order.push(current);
        }
        continue;
      }
      var eq = line.indexOf("=");
      if (eq < 1) throw new Error("строка " + (i + 1) + ": ожидается имя = значение");
      if (!current) throw new Error("строка " + (i + 1) + ": ключ вне секции");
      var key = line.slice(0, eq).trim();
      var value = line.slice(eq + 1).trim();
      if (value.length >= 2 && ((value.charAt(0) === '"' && value.charAt(value.length - 1) === '"') || (value.charAt(0) === "'" && value.charAt(value.length - 1) === "'"))) {
        value = value.slice(1, -1);
      }
      sections[current][key] = value;
    }
    return { sections: sections, order: order };
  }

  function iniValue(section, key) {
    if (!section) return undefined;
    var wanted = String(key).toLowerCase();
    var keys = Object.keys(section);
    for (var i = 0; i < keys.length; i += 1) {
      if (keys[i].toLowerCase() === wanted) return section[keys[i]];
    }
    return undefined;
  }

  function iniBool(value, label) {
    var text = String(value == null ? "" : value).trim().toLowerCase();
    if (text === "true" || text === "1" || text === "yes") return true;
    if (text === "false" || text === "0" || text === "no") return false;
    throw new Error(label + ": ожидается true или false");
  }

  function iniInt(section, key, label, min, max, step) {
    var raw = iniValue(section, key);
    if (raw == null || raw === "") throw new Error(label + ": не заполнено");
    var number = Number(String(raw).replace(",", "."));
    if (!isFinite(number) || Math.floor(number) !== number) throw new Error(label + ": нужно целое число");
    if (number < min || number > max || (step > 1 && (number - min) % step !== 0)) {
      throw new Error(label + ": допустимо от " + min + " до " + max + (step > 1 ? " с шагом " + step : ""));
    }
    return number;
  }

  function parseConfig(text) {
    var parsed = parseIni(text);
    var sections = parsed.sections;
    var broker = sections.broker;
    if (!broker) throw new Error("нет секции [broker]");
    var brokerKeys = { url: "url", username: "username", telemetryTopic: "telemetry_topic", controlTopic: "control_topic" };
    var defaults = {
      url: iniValue(broker, brokerKeys.url),
      username: iniValue(broker, brokerKeys.username),
      telemetryTopic: iniValue(broker, brokerKeys.telemetryTopic),
      controlTopic: iniValue(broker, brokerKeys.controlTopic),
    };
    Object.keys(brokerKeys).forEach(function (key) {
      if (!defaults[key]) throw new Error("[broker]: не заполнено поле " + brokerKeys[key]);
    });
    if (!/^wss?:\/\//i.test(defaults.url)) throw new Error("[broker]: url должен начинаться с wss:// или ws://");
    if (window.location.protocol === "https:" && !/^wss:\/\//i.test(defaults.url)) throw new Error("[broker]: на HTTPS-странице url должен начинаться с wss://");
    try {
      var parsedUrl = new URL(defaults.url);
      if (!parsedUrl.hostname) throw new Error("empty host");
    } catch (error) {
      throw new Error("[broker]: адрес записан с ошибкой");
    }
    if (defaults.telemetryTopic === defaults.controlTopic) throw new Error("[broker]: топики телеметрии и управления должны различаться");

    var profiles = [];
    parsed.order.forEach(function (sectionName) {
      if (sectionName.indexOf("water.profile.") !== 0) return;
      var id = sectionName.slice("water.profile.".length);
      if (!/^[a-z0-9][a-z0-9_-]*$/.test(id)) throw new Error("[" + sectionName + "]: id профиля может содержать только a-z, 0-9, _ и -");
      var section = sections[sectionName];
      var name = String(iniValue(section, "name") || "").trim();
      if (!name) throw new Error("[" + sectionName + "]: не заполнено name");
      var profile = {
        L: { day: iniInt(section, "L_day", sectionName + ".L_day", 5, 80, 5), night: iniInt(section, "L_night", sectionName + ".L_night", 5, 80, 5) },
        R: { day: iniInt(section, "R_day", sectionName + ".R_day", 5, 80, 5), night: iniInt(section, "R_night", sectionName + ".R_night", 5, 80, 5) },
        A: { day: iniInt(section, "A_day", sectionName + ".A_day", 5, 20, 1), night: iniInt(section, "A_night", sectionName + ".A_night", 5, 20, 1) },
        P: iniBool(iniValue(section, "P"), sectionName + ".P"),
        C: iniBool(iniValue(section, "C"), sectionName + ".C"),
      };
      var check = Proto.validateProfile(profile);
      if (!check.ok) throw new Error("[" + sectionName + "]: " + check.errors.join("; "));
      profiles.push({ id: id, name: name, command: Proto.encodeControl(profile), profile: profile });
    });
    if (!profiles.length) throw new Error("нет ни одного профиля [water.profile.*]");
    return { defaults: defaults, profiles: profiles };
  }

  function loadConfig() {
    return fetch(CONFIG_FILE, { cache: "no-store" }).then(function (response) {
      if (!response.ok) throw new Error("config.ini: HTTP " + response.status);
      return response.text();
    }).then(function (text) {
      var config = parseConfig(text);
      DEFAULTS.url = config.defaults.url;
      DEFAULTS.username = config.defaults.username;
      DEFAULTS.telemetryTopic = config.defaults.telemetryTopic;
      DEFAULTS.controlTopic = config.defaults.controlTopic;
      PROFILES = config.profiles;
    });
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
      url: DEFAULTS.url,
      username: DEFAULTS.username,
      password: stored.password,
      telemetryTopic: DEFAULTS.telemetryTopic,
      controlTopic: DEFAULTS.controlTopic,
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
  function fmtTemp(value) {
    if (value == null || !isFinite(value)) return "—";
    return Number(value).toFixed(1);
  }
  function fmtPressure(value) {
    if (value == null || !isFinite(value)) return "—";
    return Number(value).toFixed(2);
  }
  function fmtPressureTarget(value) {
    if (value == null || !isFinite(value)) return "—";
    return Number(value).toFixed(1);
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
    var kind = "wait";
    var label = "Подключение";

    if (state.status === "connected") {
      kind = "ok";
      label = "В сети";
    } else if (state.status === "offline" || state.status === "error") {
      kind = "bad";
    }

    pill.dataset.kind = kind;
    text.textContent = label;
    updateStaleUi();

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

  function pad2(value) {
    return (value < 10 ? "0" : "") + value;
  }
  function formatUpdated(ts) {
    var d = new Date(ts);
    return d.getHours() + ":" + pad2(d.getMinutes()) + ":" + pad2(d.getSeconds()) + " " +
      pad2(d.getDate()) + "." + pad2(d.getMonth() + 1) + "." + d.getFullYear();
  }
  function renderDiag() {
    var el = $("diagUpdated");
    if (!el) return;
    el.textContent = state.telemetryAt ? formatUpdated(state.telemetryAt) : "—";
  }

  function setStatus(status) {
    var previous = state.status;
    state.status = status;
    renderConnUi();
    if (previous === status) return;
    if (status === "error") {
      showToast(errorText(state.lastError) || "Не удалось подключиться к брокеру.");
    } else if (status === "offline") {
      showToast("Связь с брокером потеряна." + (state.telemetryAt ? " Показаны последние данные." : ""));
    }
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
    if (symbol === "+") return { text: "Вкл", kind: "on" };
    if (symbol === "x") return { text: "Запрет", kind: "blocked" };
    if (symbol === "-") return { text: "Выкл", kind: "off" };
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
      setText(key + "-temp", fmtTemp(b.temp));
      setText(key + "-target", fmt(b.setpoint));
      setTempUnit(key + "-unit", b.tempError);
      setText("home-" + key + "-temp", fmtTemp(b.temp));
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
    setText("P-actual", fmtPressure(d.P.actual));
    setText("P-low", fmtPressureTarget(d.P.low));
    setText("P-high", fmtPressureTarget(d.P.high));
    setText("home-P-actual", fmtPressure(d.P.actual));
    setText("home-P-low", fmtPressureTarget(d.P.low));
    setText("home-P-high", fmtPressureTarget(d.P.high));
    setIndicator("home-P-ind", d.P.state);

    setChip("C-state", stateMeta(d.C.state, "C"));
    setText("C-period", fmt(d.C.periodMin));
    setIndicator("home-C-ind", d.C.state);

    setChip("A-state", stateMeta(d.A.state, "A"));
    setText("A-temp", fmtTemp(d.A.temp));
    setText("A-target", fmt(d.A.setpoint));
    setTempUnit("A-unit", d.A.tempError);
    setIndicator("home-A-ind", d.A.state);
  }

  function tickAge() {
    updateStaleUi();
    renderDiag();
    var el = $("updatedAt");
    if (!state.telemetryAt) {
      el.textContent = state.status === "connected" ? "Подключено. Ждём телеметрию…" : "Данные ещё не получены";
      el.dataset.stale = "false";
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

  function renderSettingOutput(name, value, unit, withGap) {
    var output = $("out-" + name);
    if (!output) return;
    output.textContent = "";
    var number = document.createElement("span");
    number.className = "setting-number";
    number.textContent = String(value);
    var unitSpan = document.createElement("span");
    unitSpan.className = "setting-unit";
    unitSpan.textContent = (withGap ? " " : "") + unit;
    output.appendChild(number);
    output.appendChild(unitSpan);
  }

  function syncField(name) {
    var input = $("profileForm").elements[name];
    if (!input) return;
    var n = Number(input.value);
    if (name === "C-period") {
      var period = circulationPeriod(input);
      renderSettingOutput(name, period, "мин", true);
      input.setAttribute("aria-valuetext", period + " мин");
    } else {
      renderSettingOutput(name, n, "°C", true);
      input.setAttribute("aria-valuetext", n + " °C");
    }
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
      form.querySelector('input[name="P-perm"]').checked = p.P;
      form.querySelector('input[name="C-perm"]').checked = p.C;
    }
  }

  function circulationPeriod(input) {
    var index = Number(input.value);
    if (!isFinite(index)) index = 0;
    index = Math.max(0, Math.min(CIRC_PERIOD_VALUES.length - 1, Math.round(index)));
    return CIRC_PERIOD_VALUES[index];
  }

  function circulationPeriodIndex(value) {
    return CIRC_PERIOD_VALUES.indexOf(Number(value));
  }

  function circulationTimeText(index) {
    var hour = (CIRC_TIME_ORIGIN + Number(index)) % 24;
    if (!isFinite(hour)) hour = CIRC_TIME_ORIGIN;
    return hour + ":00";
  }

  function validCircTimeIndex(value) {
    var n = Number(value);
    return isFinite(n) && Math.floor(n) === n && n >= CIRC_TIME_MIN && n <= CIRC_TIME_MAX;
  }

  function snapCircTime(value, fallback) {
    var n = Number(value);
    if (!isFinite(n)) return fallback;
    return Math.max(CIRC_TIME_MIN, Math.min(CIRC_TIME_MAX, Math.round(n)));
  }

  function normalizeCirculation(value) {
    if (!value || typeof value !== "object" || circulationPeriodIndex(value.periodMin) < 0) return null;
    var start = validCircTimeIndex(value.startIndex) ? Number(value.startIndex) : CIRC_TIME_DEFAULT_START;
    var end = validCircTimeIndex(value.endIndex) ? Number(value.endIndex) : CIRC_TIME_DEFAULT_END;
    if (start > end) { var swap = start; start = end; end = swap; }
    return { periodMin: Number(value.periodMin), startIndex: start, endIndex: end };
  }

  function renderCirculationWidgetTimes() {
    var start = $("C-start-time"), end = $("C-end-time");
    if (start) start.textContent = circulationTimeText(state.circulation.startIndex);
    if (end) end.textContent = circulationTimeText(state.circulation.endIndex);
  }

  function renderCirculationRange() {
    var startInput = $("circStart"), endInput = $("circEnd"), range = $("circulationRange");
    if (!startInput || !endInput || !range) return;
    var start = snapCircTime(startInput.value, CIRC_TIME_DEFAULT_START);
    var end = snapCircTime(endInput.value, CIRC_TIME_DEFAULT_END);
    range.style.setProperty("--low", String((start - CIRC_TIME_MIN) / (CIRC_TIME_MAX - CIRC_TIME_MIN)));
    range.style.setProperty("--high", String((end - CIRC_TIME_MIN) / (CIRC_TIME_MAX - CIRC_TIME_MIN)));
    $("circStartValue").textContent = circulationTimeText(start);
    $("circEndValue").textContent = circulationTimeText(end);
    startInput.setAttribute("aria-valuetext", circulationTimeText(start));
    endInput.setAttribute("aria-valuetext", circulationTimeText(end));
  }

  function readCirculationDraft() {
    var form = $("profileForm");
    var start = snapCircTime(form.elements["C-start"].value, CIRC_TIME_DEFAULT_START);
    var end = snapCircTime(form.elements["C-end"].value, CIRC_TIME_DEFAULT_END);
    if (start > end) { var swap = start; start = end; end = swap; }
    return { periodMin: circulationPeriod(form.elements["C-period"]), startIndex: start, endIndex: end };
  }

  function applyCirculationToForm(c) {
    var form = $("profileForm");
    var periodIndex = circulationPeriodIndex(c && c.periodMin);
    form.elements["C-period"].value = String(periodIndex >= 0 ? periodIndex : 0);
    var start = snapCircTime(c && c.startIndex, CIRC_TIME_DEFAULT_START);
    var end = snapCircTime(c && c.endIndex, CIRC_TIME_DEFAULT_END);
    if (start > end) { var swap = start; start = end; end = swap; }
    form.elements["C-start"].value = String(start);
    form.elements["C-end"].value = String(end);
    syncField("C-period");
    renderCirculationRange();
  }

  function saveCirculation(c) {
    state.circulation = { periodMin: c.periodMin, startIndex: c.startIndex, endIndex: c.endIndex };
    storageSet(LS.circulation, JSON.stringify(state.circulation));
    renderCirculationWidgetTimes();
  }

  function refreshCirculationControls() {
    var form = $("profileForm");
    var cBlock = form.querySelector('input[name="C-perm"]');
    var group = $("circulationGroup");
    if (!cBlock || !group) return;
    var enabled = !!cBlock.checked;
    group.classList.toggle("circulation-disabled", !enabled);
    group.classList.toggle("section-off", !enabled);
    group.querySelectorAll(".temp-slider, .pump-input").forEach(function (input) {
      input.disabled = !enabled;
    });
  }

  function handleCirculationTimeInput(event) {
    var form = $("profileForm");
    var startInput = form.elements["C-start"], endInput = form.elements["C-end"];
    if (!startInput || !endInput) return;
    var start = snapCircTime(startInput.value, CIRC_TIME_DEFAULT_START);
    var end = snapCircTime(endInput.value, CIRC_TIME_DEFAULT_END);
    if (event.target === startInput && start > end) start = end;
    if (event.target === endInput && end < start) end = start;
    startInput.value = String(start);
    endInput.value = String(end);
    renderCirculationRange();
  }

  function snapPumpValue(value) {
    var n = Number(value);
    if (!isFinite(n)) n = PUMP_MIN;
    var k = Math.round((n - PUMP_MIN) / PUMP_STEP);
    var snapped = Math.max(PUMP_MIN, Math.min(PUMP_MAX, PUMP_MIN + k * PUMP_STEP));
    return Number(snapped.toFixed(1));
  }

  function pumpFraction(value) {
    return (value - PUMP_MIN) / (PUMP_MAX - PUMP_MIN);
  }

  function validPumpRange(r) {
    if (!r || typeof r !== "object") return false;
    var low = Number(r.low), high = Number(r.high);
    return isFinite(low) && isFinite(high) && low <= high &&
      Math.abs(snapPumpValue(low) - low) < 1e-6 &&
      Math.abs(snapPumpValue(high) - high) < 1e-6;
  }

  function renderPumpRange() {
    var lowInput = $("pumpLow"), highInput = $("pumpHigh"), range = $("pumpRange");
    if (!lowInput || !highInput || !range) return;
    var low = snapPumpValue(lowInput.value), high = snapPumpValue(highInput.value);
    range.style.setProperty("--low", String(pumpFraction(low)));
    range.style.setProperty("--high", String(pumpFraction(high)));
    $("pumpOnValue").textContent = low.toFixed(1);
    $("pumpOffValue").textContent = high.toFixed(1);
    lowInput.setAttribute("aria-valuetext", low.toFixed(1) + " бар");
    highInput.setAttribute("aria-valuetext", high.toFixed(1) + " бар");
  }

  function applyPumpRangeToForm(r) {
    var low = snapPumpValue(r && r.low), high = snapPumpValue(r && r.high);
    if (low > high) { var swap = low; low = high; high = swap; }
    $("pumpLow").value = low.toFixed(1);
    $("pumpHigh").value = high.toFixed(1);
    renderPumpRange();
  }

  function readPumpRangeDraft() {
    var low = snapPumpValue($("pumpLow").value), high = snapPumpValue($("pumpHigh").value);
    return low <= high ? { low: low, high: high } : { low: high, high: low };
  }

  function savePumpRange(r) {
    state.pumpRange = { low: r.low, high: r.high };
    storageSet(LS.pumpRange, JSON.stringify(state.pumpRange));
  }

  function refreshPumpControls() {
    var form = $("profileForm");
    var pBlock = form.querySelector('input[name="P-perm"]');
    var range = $("pumpRange"), group = $("pumpGroup");
    if (!pBlock || !range) return;
    var enabled = !!pBlock.checked;
    range.classList.toggle("inactive", !enabled);
    if (group) {
      group.classList.toggle("pump-disabled", !enabled);
      group.classList.toggle("section-off", !enabled);
    }
    $("pumpLow").disabled = !enabled;
    $("pumpHigh").disabled = !enabled;
  }

  function validPermissions(p) {
    if (!p || typeof p !== "object") return false;
    return ["A", "L0", "L1", "R0", "R1"].every(function (key) { return typeof p[key] === "boolean"; });
  }

  function readPermissionDraft() {
    var form = $("profileForm"), draft = {};
    PERMISSION_FIELDS.forEach(function (name) {
      var input = form.elements[name];
      draft[PERMISSION_KEYS[name]] = !!(input && input.checked);
    });
    return draft;
  }

  function applyPermissionsToForm(p) {
    var form = $("profileForm");
    PERMISSION_FIELDS.forEach(function (name) {
      var input = form.elements[name];
      if (input) input.checked = p && typeof p[PERMISSION_KEYS[name]] === "boolean" ? p[PERMISSION_KEYS[name]] : true;
    });
  }

  function savePermissions(p) {
    state.permissions = p;
    storageSet(LS.switches, JSON.stringify(state.permissions));
  }

  function refreshHeatControls() {
    var form = $("profileForm");
    var block = form.elements["A-perm"], group = $("heatGroup");
    if (!block || !group) return;
    var enabled = !!block.checked;
    group.classList.toggle("heat-disabled", !enabled);
    group.classList.toggle("section-off", !enabled);
    group.querySelectorAll(".temp-slider").forEach(function (slider) { slider.disabled = !enabled; });
  }

  function refreshBoilerControls(key, groupId) {
    var form = $("profileForm");
    var first = form.elements[key + "-stage-0"], second = form.elements[key + "-stage-1"], group = $(groupId);
    if (!first || !second || !group) return;
    var enabled = first.checked || second.checked;
    group.classList.toggle("boiler-disabled", !enabled);
    group.classList.toggle("section-off", !enabled);
    group.querySelectorAll(".temp-slider").forEach(function (slider) { slider.disabled = !enabled; });
  }

  function refreshPermissionControls() {
    refreshHeatControls();
    refreshBoilerControls("L", "boilerLGroup");
    refreshBoilerControls("R", "boilerRGroup");
  }

  function handlePumpInput(event) {
    var lowInput = $("pumpLow"), highInput = $("pumpHigh");
    if (!lowInput || !highInput) return;
    var low = snapPumpValue(lowInput.value), high = snapPumpValue(highInput.value);
    if (event.target === lowInput && low > high) low = high;
    if (event.target === highInput && high < low) high = low;
    lowInput.value = low.toFixed(1);
    highInput.value = high.toFixed(1);
    renderPumpRange();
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
    applyCirculationToForm(state.circulation);
    applyPumpRangeToForm(state.pumpRange);
    applyPermissionsToForm(state.permissions);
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
      P: pBlock.checked,
      C: cBlock.checked,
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
    if (!saved) return "Выберите профиль";
    var id = matchingPreset(saved);
    return id ? presetById(id).name : "Ручной выбор";
  }

  function renderProfileLabels() {
    var id = state.savedProfile ? matchingPreset(state.savedProfile) : "";
    var name = savedProfileName();
    $("homeProfileName").textContent = name;
    var triggerLabel = $("profileTriggerLabel");
    if (triggerLabel) triggerLabel.textContent = name;
    var picker = $("profilePicker");
    if (picker) picker.dataset.empty = state.savedProfile ? "false" : "true";
    document.querySelectorAll("#profileMenu .profile-option").forEach(function (option) {
      option.setAttribute("aria-selected", option.dataset.preset === id ? "true" : "false");
    });
  }

  function renderProfileChoices() {
    var presets = $("profilePresets"), menu = $("profileMenu");
    if (!presets || !menu) return;
    presets.textContent = "";
    menu.textContent = "";
    PROFILES.forEach(function (preset) {
      var button = document.createElement("button");
      button.className = "preset";
      button.type = "button";
      button.dataset.preset = preset.id;
      button.setAttribute("aria-pressed", "false");
      button.textContent = preset.name;
      presets.appendChild(button);

      var option = document.createElement("button");
      option.className = "profile-option";
      option.type = "button";
      option.setAttribute("role", "option");
      option.setAttribute("aria-selected", "false");
      option.dataset.preset = preset.id;
      option.textContent = preset.name;
      menu.appendChild(option);
    });
  }

  function refreshProfileControls() {
    var trigger = $("profileTrigger");
    if (trigger) trigger.disabled = state.sending || !connectionReady();
    if (state.sending || !connectionReady()) closeProfileMenu(false);
    refreshProfileForm();
  }

  function profileMenuOpen() {
    var menu = $("profileMenu");
    return !!menu && !menu.hidden;
  }

  function closeProfileMenu(focusTrigger) {
    var menu = $("profileMenu"), trigger = $("profileTrigger"), picker = $("profilePicker");
    if (!menu || !trigger) return;
    menu.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
    if (picker) picker.classList.remove("open");
    if (focusTrigger) trigger.focus({ preventScroll: true });
  }

  function openProfileMenu() {
    var menu = $("profileMenu"), trigger = $("profileTrigger");
    if (!menu || !trigger || trigger.disabled) return;
    menu.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
    $("profilePicker").classList.add("open");
    var selected = menu.querySelector('.profile-option[aria-selected="true"]');
    var option = selected || menu.querySelector(".profile-option");
    if (option) option.focus({ preventScroll: true });
  }

  function toggleProfileMenu() {
    if (profileMenuOpen()) closeProfileMenu(true);
    else openProfileMenu();
  }

  function moveProfileFocus(delta) {
    var options = Array.prototype.slice.call(document.querySelectorAll("#profileMenu .profile-option"));
    if (!options.length) return;
    var index = options.indexOf(document.activeElement);
    if (index < 0) index = delta > 0 ? -1 : options.length;
    var next = (index + delta + options.length) % options.length;
    options[next].focus({ preventScroll: true });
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
    refreshCirculationControls();
    refreshPumpControls();
    refreshPermissionControls();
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
        saveCirculation(readCirculationDraft());
        savePumpRange(readPumpRangeDraft());
        savePermissions(readPermissionDraft());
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

  // Choosing a profile in the custom menu applies it immediately, without
  // the gear dialog. On failure the trigger returns to the remembered profile.
  function applyProfileFromPreset(id) {
    var preset = presetById(id);
    if (!preset) return;
    closeProfileMenu(true);
    if (state.sending) { renderProfileLabels(); return; }
    if (!connectionReady()) {
      renderProfileLabels();
      showToast("Нет связи с брокером");
      return;
    }
    $("profileTriggerLabel").textContent = preset.name;
    $("profilePicker").dataset.empty = "false";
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
    var c = state.conn || freshConn();
    $("inpPassword").value = c.password || "";
    $("connUrl").textContent = c.url || DEFAULTS.url;
    $("connUsername").textContent = c.username || DEFAULTS.username;
    $("connTelemetry").textContent = c.telemetryTopic || DEFAULTS.telemetryTopic;
    $("connControl").textContent = c.controlTopic || DEFAULTS.controlTopic;
    $("inpClientId").value = c.clientId || randomClientId();
    $("forgetBtn").hidden = !state.savedConn;
    renderDiag();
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
    var current = state.conn || freshConn();
    var conn = {
      url: current.url || DEFAULTS.url,
      username: current.username || DEFAULTS.username,
      password: $("inpPassword").value,
      telemetryTopic: current.telemetryTopic || DEFAULTS.telemetryTopic,
      controlTopic: current.controlTopic || DEFAULTS.controlTopic,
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
    if (window.location.hash === "#/water") return "water";
    if (window.location.hash === "#/heating") return "heating";
    return "home";
  }

  function setView(view) {
    var isHome = view === "home";
    $("homeView").hidden = !isHome;
    $("waterView").hidden = view !== "water";
    $("heatingView").hidden = view !== "heating";
    $("homeBrand").hidden = !isHome;
    $("subpageHeading").hidden = isHome;
    $("subpageTitle").textContent = view === "heating" ? "Отопление" : "Водоснабжение";
    $("app").dataset.view = view;
    document.title = view === "water" ? "Водоснабжение — Квант" : view === "heating" ? "Отопление — Квант" : "Квант";
    closeProfileMenu(false);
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

  function openHeating() {
    if (viewFromLocation() === "heating") return;
    window.history.pushState({ kvantView: "heating", fromHome: true }, "", "#/heating");
    setView("heating");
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
    var hash = view === "water" ? "#/water" : view === "heating" ? "#/heating" : "#/";
    if (!stateValue || stateValue.kvantView !== view) {
      window.history.replaceState(
        { kvantView: view, fromHome: false },
        "",
        window.location.pathname + window.location.search + hash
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

    var savedCirculation = readJson(LS.circulation);
    var normalizedCirculation = normalizeCirculation(savedCirculation);
    if (normalizedCirculation) state.circulation = normalizedCirculation;

    var savedPumpRange = readJson(LS.pumpRange);
    if (validPumpRange(savedPumpRange)) {
      state.pumpRange = { low: Number(savedPumpRange.low), high: Number(savedPumpRange.high) };
    }

    var savedPermissions = readJson(LS.switches);
    if (validPermissions(savedPermissions)) {
      state.permissions = {
        A: savedPermissions.A,
        L0: savedPermissions.L0,
        L1: savedPermissions.L1,
        R0: savedPermissions.R0,
        R1: savedPermissions.R1,
      };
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
    $("openWaterBtn").addEventListener("click", openWater);
    $("openHeatingBtn").addEventListener("click", openHeating);
    $("backBtn").addEventListener("click", goHomeBack);
    $("openProfileBtn").addEventListener("click", openProfileDialog);
    $("profileTrigger").addEventListener("click", toggleProfileMenu);
    $("profileTrigger").addEventListener("keydown", function (event) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        if (!profileMenuOpen()) openProfileMenu();
      }
    });
    $("profileMenu").addEventListener("click", function (event) {
      var option = event.target.closest(".profile-option");
      if (!option) return;
      applyProfileFromPreset(option.dataset.preset);
    });
    $("profileMenu").addEventListener("keydown", function (event) {
      if (event.key === "Escape") {
        event.preventDefault();
        closeProfileMenu(true);
      } else if (event.key === "ArrowDown") {
        event.preventDefault();
        moveProfileFocus(1);
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        moveProfileFocus(-1);
      } else if (event.key === "Home" || event.key === "End") {
        event.preventDefault();
        var options = Array.prototype.slice.call(document.querySelectorAll("#profileMenu .profile-option"));
        if (options.length) options[event.key === "Home" ? 0 : options.length - 1].focus({ preventScroll: true });
      }
    });
    document.addEventListener("click", function (event) {
      if (!$("profilePicker").contains(event.target)) closeProfileMenu(false);
    });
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

    ["pumpLow", "pumpHigh"].forEach(function (id) {
      $(id).addEventListener("input", handlePumpInput);
    });
    ["circStart", "circEnd"].forEach(function (id) {
      $(id).addEventListener("input", handleCirculationTimeInput);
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

  function startApp() {
    renderProfileChoices();
    restore();
    bind();
    syncViewFromLocation();
    initInstallPrompt();
    refreshThemeColor();
    window.addEventListener("pageshow", refreshThemeColor);
    if (state.telemetry) renderTelemetry();
    renderCirculationWidgetTimes();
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
    if (state.configError) showToast(state.configError);

    // Small hook for local UI tests. Publishing still goes through mqtt.js.
    window.__heatingDebug = {
      protocol: Proto,
      injectTelemetry: function (raw) { handleTelemetry(raw); },
      setStatusForTest: function (status) { setStatus(status); },
      openProfileForTest: openProfileDialog,
      openWaterForTest: openWater,
      openHeatingForTest: openHeating,
      openProfileMenuForTest: openProfileMenu,
      closeProfileMenuForTest: closeProfileMenu,
      goHomeForTest: goHomeBack,
      tickForTest: tickAge,
      renderProfileLabels: renderProfileLabels,
      profiles: PROFILES,
      configDefaults: DEFAULTS,
      parseConfig: parseConfig,
      state: state,
    };
  }

  function registerServiceWorker() {
    if (!("serviceWorker" in navigator)) return;
    var register = function () {
      navigator.serviceWorker.register("./sw.js", { scope: "./", updateViaCache: "none" }).catch(function (error) {
        console.warn("Service worker:", error);
      });
    };
    if (document.readyState === "complete") register();
    else window.addEventListener("load", register, { once: true });
  }

  function boot() {
    loadConfig().catch(function (error) {
      state.configError = "Не удалось прочитать config.ini: " + (error && error.message ? error.message : "ошибка") + ". Используются встроенные значения.";
      console.warn("config.ini:", error);
    }).then(startApp);
  }

  registerServiceWorker();
  boot();
})();
