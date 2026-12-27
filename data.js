(function (root, factory) {
  "use strict";
  var api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.HeatingData = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  // ---------- MQTT protocol ----------
  var NUM = "-?\\d+(?:[.,]\\d+)?";
  var TELEMETRY_RE = new RegExp(
    "^L([+\\-xX]{2})\\s+(" + NUM + ")(e)?\\s*:\\s*(" + NUM + ")\\s+" +
    "R([+\\-xX]{2})\\s+(" + NUM + ")(e)?\\s*:\\s*(" + NUM + ")\\s+" +
    "P([+\\-xX])\\s+(" + NUM + ")\\s*:\\s*(" + NUM + ")\\s*:\\s*(" + NUM + ")\\s+" +
    "C([+\\-xX])\\s+(" + NUM + ")\\s*s\\s*:\\s*(" + NUM + ")\\s*m\\s+" +
    "A([+\\-xX])\\s+(" + NUM + ")(e)?\\s*:\\s*(" + NUM + ")\\s*$",
    "i"
  );

  function num(value) {
    return parseFloat(String(value).replace(",", "."));
  }
  function state(value) {
    return String(value).toLowerCase();
  }
  function stages(value) {
    return state(value).split("");
  }

  function parseTelemetry(raw) {
    var text = String(raw == null ? "" : raw).trim();
    if (!text) return { ok: false, error: "Пустая строка телеметрии" };
    var m = TELEMETRY_RE.exec(text);
    if (!m) return { ok: false, error: "Формат строки не распознан" };
    var data = {
      L: { stages: stages(m[1]), temp: num(m[2]), tempError: !!m[3], setpoint: num(m[4]) },
      R: { stages: stages(m[5]), temp: num(m[6]), tempError: !!m[7], setpoint: num(m[8]) },
      P: { state: state(m[9]), low: num(m[10]), actual: num(m[11]), high: num(m[12]) },
      C: { state: state(m[13]), workSec: num(m[14]), periodMin: num(m[15]) },
      A: { state: state(m[16]), temp: num(m[17]), tempError: !!m[18], setpoint: num(m[19]) },
    };
    return { ok: true, data: data };
  }

  function isTemp(v) {
    return typeof v === "number" && isFinite(v) && Math.floor(v) === v && v >= 5 && v <= 90;
  }

  function validateProfile(profile) {
    var errors = [];
    if (!profile || typeof profile !== "object") return { ok: false, errors: ["Нет данных профиля"] };
    ["L", "R", "A"].forEach(function (key) {
      var group = profile[key];
      if (!group || typeof group !== "object") {
        errors.push(key + ": не заполнено");
        return;
      }
      if (!isTemp(group.day)) errors.push(key + ": дневная — целое число 5–90");
      if (!isTemp(group.night)) errors.push(key + ": ночная — целое число 5–90");
    });
    if (typeof profile.P !== "boolean") errors.push("Насос: выберите «Разрешить» или «Запретить»");
    if (typeof profile.C !== "boolean") errors.push("Циркуляция: выберите «Разрешить» или «Запретить»");
    return { ok: errors.length === 0, errors: errors };
  }

  function encodeControl(profile) {
    var check = validateProfile(profile);
    if (!check.ok) throw new Error(check.errors.join("; "));
    return "L" + profile.L.day + ":" + profile.L.night +
      " R" + profile.R.day + ":" + profile.R.night +
      " A" + profile.A.day + ":" + profile.A.night +
      " P" + (profile.P ? "+" : "-") +
      " C" + (profile.C ? "+" : "-");
  }

  function cloneProfile(profile) {
    return {
      L: { day: profile.L.day, night: profile.L.night },
      R: { day: profile.R.day, night: profile.R.night },
      A: { day: profile.A.day, night: profile.A.night },
      P: profile.P,
      C: profile.C,
    };
  }

  function errorText(error) {
    var message = "";
    if (error) message = String(error.message || error);
    if (/not authori[sz]ed|bad username|bad user name|not allowed/i.test(message)) return "Брокер отклонил логин или пароль.";
    if (/connack|connection refused/i.test(message)) return "Брокер отклонил подключение. Проверьте логин, пароль и адрес.";
    if (/websocket|socket|network|closed|timeout|timed out|econnrefused|enotfound/i.test(message)) return "Нет соединения с брокером. Проверьте интернет и адрес WebSocket.";
    return message || "Неизвестная ошибка подключения.";
  }

  // ---------- MQTT transport ----------
  function connectMqtt(conn, handlers, mqttLib) {
    var mqtt = mqttLib || (typeof window !== "undefined" ? window.mqtt : null);
    if (!mqtt || typeof mqtt.connect !== "function") {
      throw new Error("Библиотека MQTT не загрузилась. Проверьте файл mqtt.min.js в репозитории.");
    }
    var client = mqtt.connect(conn.url, {
      clientId: conn.clientId,
      username: conn.username,
      password: conn.password,
      clean: true,
      protocolVersion: 4,
      keepalive: 30,
      reconnectPeriod: 4000,
      connectTimeout: 12000,
      resubscribe: false,
      queueQoSZero: false,
    });
    var status = "connecting";
    var callbacks = handlers || {};
    function notify(next) {
      status = next;
      if (callbacks.onStatus) callbacks.onStatus(next);
    }

    client.on("connect", function () {
      notify("connected");
      client.subscribe(conn.telemetryTopic, { qos: 0 }, function (error) {
        if (error) {
          status = "error";
          if (callbacks.onError) callbacks.onError("Не удалось подписаться на телеметрию: " + errorText(error));
        }
      });
    });
    client.on("reconnect", function () { notify("reconnecting"); });
    client.on("close", function () {
      if (status === "connected") notify("reconnecting");
    });
    client.on("offline", function () {
      if (status !== "error") notify("offline");
    });
    client.on("error", function (error) {
      status = "error";
      if (callbacks.onError) callbacks.onError(errorText(error));
    });
    client.on("message", function (topic, payload) {
      if (topic === conn.telemetryTopic && callbacks.onTelemetry) {
        callbacks.onTelemetry(payload.toString());
      }
    });

    return {
      end: function () {
        try { client.removeAllListeners(); } catch (error) {}
        try { client.end(true); } catch (error) {}
      },
      reconnect: function () {
        try { client.reconnect(); } catch (error) {}
      },
      publish: function (topic, payload, options, callback) {
        return client.publish(topic, payload, options, callback);
      },
    };
  }

  return {
    parseTelemetry: parseTelemetry,
    encodeControl: encodeControl,
    validateProfile: validateProfile,
    cloneProfile: cloneProfile,
    isTemp: isTemp,
    errorText: errorText,
    connectMqtt: connectMqtt,
  };
});
