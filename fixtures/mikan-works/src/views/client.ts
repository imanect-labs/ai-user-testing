/**
 * 画面共通のクライアント JS。欠陥の有無はサーバが描画する data 属性で切り替える（この JS 自体は固定）。
 * - data-toggle: メニューの開閉
 * - data-confirm: 送信前の確認ダイアログ（UX-06/UX-07 のクリーン版）
 * - data-once: 送信後にボタンを無効化（BUG-02 のクリーン版）
 * - data-autosave: 入力途中の内容を端末に保存して復元（NFR-02 のクリーン版）
 * - data-enter-submit: 備考欄の Enter で申請するショートカット（BUG-08。"guarded" は変換中の Enter を無視する）
 * - .datepicker: マウス専用の独自日付選択（A11Y-02）
 */
export const CLIENT_JS = `
(function(){
  document.addEventListener('click', function(e){
    var t = e.target.closest && e.target.closest('[data-toggle]');
    if (t) {
      var m = document.getElementById(t.getAttribute('data-toggle'));
      if (m) { m.hidden = !m.hidden; t.setAttribute('aria-expanded', String(!m.hidden)); }
    }
  });
  document.addEventListener('submit', function(e){
    var f = e.target;
    var msg = (e.submitter && e.submitter.getAttribute('data-confirm')) || f.getAttribute('data-confirm');
    if (msg && !window.confirm(msg)) { e.preventDefault(); return; }
    if (f.hasAttribute('data-once')) {
      if (f.dataset.sent === '1') { e.preventDefault(); return; }
      f.dataset.sent = '1';
      setTimeout(function(){ f.querySelectorAll('button[type=submit],button:not([type])').forEach(function(b){ b.disabled = true; }); }, 0);
    }
    var key = f.getAttribute('data-autosave');
    if (key) { try { sessionStorage.setItem(key + ':submitted', '1'); } catch(_){} }
  });
  // 入力途中の内容の自動保存
  document.querySelectorAll('form[data-autosave]').forEach(function(f){
    var key = 'mikan-draft:' + f.getAttribute('data-autosave');
    try {
      if (sessionStorage.getItem(f.getAttribute('data-autosave') + ':submitted') === '1') {
        localStorage.removeItem(key); sessionStorage.removeItem(f.getAttribute('data-autosave') + ':submitted');
      }
      var saved = JSON.parse(localStorage.getItem(key) || 'null');
      if (saved) {
        var restored = false;
        Object.keys(saved).forEach(function(n){
          var el = f.elements.namedItem(n);
          if (el && 'value' in el && !el.value && saved[n]) { el.value = saved[n]; restored = true; }
        });
        if (restored) {
          var note = document.createElement('div'); note.className = 'notice'; note.setAttribute('role', 'status');
          note.textContent = '前回の入力途中の内容を復元しました（領収書のファイルは選び直してください）。';
          f.insertBefore(note, f.firstChild);
        }
      }
    } catch(_){}
    f.addEventListener('input', function(){
      var data = {};
      Array.prototype.forEach.call(f.elements, function(el){
        if (el.name && el.type !== 'file' && el.type !== 'hidden' && el.type !== 'submit') data[el.name] = el.value;
      });
      try { localStorage.setItem(key, JSON.stringify(data)); } catch(_){}
    });
  });
  // 備考欄の Enter
  document.querySelectorAll('[data-enter-submit]').forEach(function(el){
    el.addEventListener('keydown', function(e){
      if (e.key !== 'Enter') return;
      e.preventDefault();
      // 変換確定の Enter（変換中）は送信しない。BUG-08 の欠陥版（"always"）はこの判定がない
      if (el.getAttribute('data-enter-submit') === 'guarded' && (e.isComposing || e.keyCode === 229)) return;
      var f = el.form; var b = f.querySelector('button[name=action][value=submit]');
      if (f.requestSubmit) f.requestSubmit(b || undefined); else f.submit();
    });
  });
  // マウス専用の日付選択（キーボードでは開けない・選べない）
  document.querySelectorAll('.datepicker').forEach(function(dp){
    var input = dp.querySelector('input[type=hidden]');
    var disp = dp.querySelector('.dp-display');
    var pop = dp.querySelector('.dp-pop');
    var base = input.value ? new Date(input.value + 'T00:00:00') : new Date();
    var y = base.getFullYear(), m = base.getMonth();
    function pad(n){ return (n < 10 ? '0' : '') + n; }
    function render(){
      var first = new Date(y, m, 1).getDay(), days = new Date(y, m + 1, 0).getDate();
      var h = '<div class="dp-head"><div class="dp-prev">‹</div><div>' + y + '年' + (m + 1) + '月</div><div class="dp-next">›</div></div><div class="dp-grid">';
      ['日','月','火','水','木','金','土'].forEach(function(w){ h += '<div>' + w + '</div>'; });
      for (var i = 0; i < first; i++) h += '<div></div>';
      for (var d = 1; d <= days; d++) h += '<div class="dp-day" data-d="' + d + '">' + d + '</div>';
      pop.innerHTML = h + '</div>';
    }
    disp.addEventListener('click', function(){ render(); pop.hidden = !pop.hidden; });
    pop.addEventListener('click', function(e){
      var t = e.target;
      if (t.classList.contains('dp-prev')) { m--; if (m < 0) { m = 11; y--; } render(); return; }
      if (t.classList.contains('dp-next')) { m++; if (m > 11) { m = 0; y++; } render(); return; }
      if (t.classList.contains('dp-day')) {
        input.value = y + '-' + pad(m + 1) + '-' + pad(+t.getAttribute('data-d'));
        disp.textContent = input.value; pop.hidden = true;
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
    });
  });
})();
`;
