// お問い合わせフォーム：入力チェックと送信（送信先は Google Apps Script のウェブアプリ）
//
// 人には見えない自動送信対策（判定はすべてサーバー側の contact.gs で行う）
//  1. 見えない入力欄（website）に何か入っていたら自動送信
//  2. ページを開いてから送信までが早すぎたら自動送信
//  3. 本物のキー入力やタップが一度もなければ自動送信（プログラムで作った操作は数えない）
//  4. 送信のたびに、ブラウザで小さな計算（SHA-256 の計算くじ）を解かせる
//  5. 自動操作ツールで動かしているブラウザの印（navigator.webdriver、HeadlessChrome）を送る
//  6. Cloudflare Turnstile（人には見えないロボット判定）。サイトキーが設定されているときだけ使う
(function () {
  "use strict";
  const form = document.getElementById("contact-form");
  if (!form) return;

  const startedAt = performance.now();
  const signals = { trusted: 0, untrusted: 0, keys: 0, pastes: 0 };
  ["keydown", "pointerdown", "input"].forEach(function (ev) {
    form.addEventListener(ev, function (e) {
      if (e.isTrusted) signals.trusted++; else signals.untrusted++;
      if (ev === "keydown" && e.isTrusted) signals.keys++;
    }, { passive: true });
  });
  form.addEventListener("paste", function () { signals.pastes++; }, { passive: true });

  // ?type=intern などで種別を最初から選んでおく
  const preset = new URLSearchParams(location.search).get("type");
  if (preset) {
    const radio = form.querySelector('input[name="type"][data-key="' + CSS.escape(preset) + '"]');
    if (radio) radio.checked = true;
  }

  const errorBox = form.querySelector(".form-error");
  const button = form.querySelector(".btn-submit");
  const done = document.querySelector(".form-done");

  // ---- Cloudflare Turnstile（見えないモード）
  const sitekey = form.dataset.turnstileSitekey;
  let turnstileReady = null;
  let widgetId = null;
  let pendingToken = null;
  if (sitekey) {
    turnstileReady = new Promise(function (resolve, reject) {
      window.onTurnstileLoad = function () {
        widgetId = window.turnstile.render(form.querySelector(".turnstile-box"), {
          sitekey: sitekey,
          execution: "execute",            // 送信ボタンを押したときに判定する
          callback: function (token) { if (pendingToken) pendingToken.resolve(token); },
          "error-callback": function (code) { if (pendingToken) pendingToken.reject(new Error("turnstile-" + code)); return true; },
        });
        resolve();
      };
      const s = document.createElement("script");
      s.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=onTurnstileLoad";
      s.async = true;
      s.onerror = reject;
      document.head.appendChild(s);
    });
  }

  // Turnstile の判定を受ける。失敗しても送信は止めない（トークンなしで送り、サーバー側で判断する）
  let usedOnce = false;
  async function turnstileToken() {
    if (!turnstileReady) return "";
    try {
      await turnstileReady;
      const token = await new Promise(function (resolve, reject) {
        pendingToken = { resolve: resolve, reject: reject };
        if (usedOnce) window.turnstile.reset(widgetId); // トークンは1回しか使えないので、2回目以降は作り直す
        window.turnstile.execute(widgetId);
        setTimeout(function () { reject(new Error("turnstile-timeout")); }, 20000);
      });
      usedOnce = true;
      return token;
    } catch (err) {
      return "";
    } finally {
      pendingToken = null;
    }
  }

  function showError(message, field) {
    errorBox.textContent = message;
    errorBox.hidden = false;
    if (field) field.focus();
  }

  function validate() {
    const f = form.elements;
    if (!f.company.value.trim()) return ["会社名・学校名を入力してください。", f.company];
    if (!f.name.value.trim()) return ["お名前を入力してください。", f.name];
    const email = f.email.value.trim();
    if (!email) return ["メールアドレスを入力してください。", f.email];
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return ["メールアドレスの形式が正しくありません。", f.email];
    if (!form.querySelector('input[name="type"]:checked')) return ["お問い合わせ種別を選んでください。", form.querySelector('input[name="type"]')];
    return null;
  }

  async function sha256Hex(text) {
    const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return Array.from(new Uint8Array(buf), function (b) { return b.toString(16).padStart(2, "0"); }).join("");
  }

  // 先頭が "000" になる nonce を探す（平均 4,096 回、通常 1 秒未満）
  async function solve(ts, email) {
    for (let nonce = 0; nonce < 2000000; nonce++) {
      if ((await sha256Hex(ts + "|" + email + "|" + nonce)).startsWith("000")) return nonce;
    }
    return -1;
  }

  form.addEventListener("submit", async function (e) {
    e.preventDefault();
    errorBox.hidden = true;
    const problem = validate();
    if (problem) { showError(problem[0], problem[1]); return; }

    const endpoint = form.dataset.endpoint;
    if (!endpoint) {
      showError("現在フォームの準備中です。しばらくしてから、もう一度お試しください。");
      return;
    }

    button.disabled = true;
    button.textContent = "送信中…";
    const f = form.elements;
    const email = f.email.value.trim();
    const ts = Date.now();
    const token = await turnstileToken();
    try {
      const payload = {
        company: f.company.value.trim(),
        name: f.name.value.trim(),
        email: email,
        type: form.querySelector('input[name="type"]:checked').value,
        message: f.message.value.trim(),
        website: f.website.value,
        elapsed: Math.round(performance.now() - startedAt),
        interactions: signals.trusted,
        untrusted: signals.untrusted,
        keys: signals.keys,
        pastes: signals.pastes,
        webdriver: navigator.webdriver === true,
        ua: navigator.userAgent,
        turnstile: token,
        ts: ts,
        nonce: await solve(ts, email),
        page: location.href
      };
      // Content-Type を付けない（text/plain）ことで、Apps Script へ直接送れる
      const res = await fetch(endpoint, { method: "POST", body: JSON.stringify(payload) });
      const data = await res.json();
      if (!data.ok) throw new Error(data.error || "送信に失敗しました。");
      form.hidden = true;
      done.hidden = false;
      done.scrollIntoView({ behavior: "smooth", block: "center" });
    } catch (err) {
      showError("送信できませんでした。時間をおいて、もう一度お試しください。");
      button.disabled = false;
      button.textContent = "送信する";
    }
  });
})();
