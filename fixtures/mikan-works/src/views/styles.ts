/** 画面共通の CSS（外部 CDN は使わない）。 */
export const CSS = `
*{box-sizing:border-box}
body{margin:0;font-family:"Hiragino Sans","Noto Sans JP",system-ui,sans-serif;color:#1f2328;background:#f6f7f9;line-height:1.6}
a{color:#0b5cad}
header.top{background:#fff;border-bottom:1px solid #d8dde3;display:flex;align-items:center;gap:16px;padding:8px 20px;flex-wrap:wrap}
header.top .brand{font-weight:700;color:#d26b00;font-size:18px;text-decoration:none;margin-right:8px}
nav.main{display:flex;gap:4px;flex-wrap:wrap;flex:1}
nav.main a{padding:6px 10px;border-radius:6px;text-decoration:none;color:#1f2328}
nav.main a.active,nav.main a:hover{background:#fff1e0}
.count{display:inline-block;min-width:20px;padding:0 6px;border-radius:10px;background:#d1242f;color:#fff;font-size:12px;text-align:center;margin-left:4px}
details.hamburger{position:relative}
details.hamburger summary{list-style:none;cursor:pointer;padding:4px 10px;font-size:20px}
details.hamburger summary::-webkit-details-marker{display:none}
details.hamburger .menu{position:absolute;left:0;top:36px;background:#fff;border:1px solid #d8dde3;border-radius:6px;padding:8px;min-width:180px;z-index:10;box-shadow:0 4px 12px rgba(0,0,0,.08)}
details.hamburger .menu a{display:block;padding:6px 8px}
.account{position:relative}
.account button.acct{border:1px solid #d8dde3;background:#fff;border-radius:18px;padding:4px 12px;cursor:pointer}
.account .menu{position:absolute;right:0;top:40px;background:#fff;border:1px solid #d8dde3;border-radius:6px;padding:10px;min-width:220px;z-index:20;box-shadow:0 4px 12px rgba(0,0,0,.08)}
.account .menu a,.account .menu button{display:block;width:100%;text-align:left;padding:6px 4px;background:none;border:0;font:inherit;color:#0b5cad;cursor:pointer}
main{max-width:1080px;margin:24px auto;padding:0 20px}
h1{font-size:22px;margin:0 0 16px}
h2{font-size:18px;margin:24px 0 10px}
.card{background:#fff;border:1px solid #d8dde3;border-radius:8px;padding:16px 20px;margin-bottom:16px}
table{border-collapse:collapse;width:100%;background:#fff}
th,td{border-bottom:1px solid #e3e6ea;padding:8px 10px;text-align:left;vertical-align:middle}
th{background:#f0f2f5;font-weight:600}
td.num,th.num{text-align:right}
.field{margin-bottom:14px}
.field label{display:block;font-weight:600;margin-bottom:4px}
.field .help{color:#57606a;font-size:13px;margin-top:2px}
.field .err{color:#b3261e;font-size:13px;margin-top:2px;font-weight:600}
input[type=text],input[type=password],input[type=number],input[type=date],input[type=time],input[type=search],select,textarea{font:inherit;padding:7px 9px;border:1px solid #8c959f;border-radius:6px;background:#fff;min-width:240px}
textarea{width:100%;min-height:80px}
button,.btn{font:inherit;padding:8px 16px;border-radius:6px;border:1px solid #8c959f;background:#fff;cursor:pointer;text-decoration:none;color:#1f2328;display:inline-block}
button.primary,.btn.primary{background:#d26b00;border-color:#b25a00;color:#fff;font-weight:600}
button.danger{background:#fff;border-color:#b3261e;color:#b3261e}
button:disabled{opacity:.5;cursor:not-allowed}
.actions{display:flex;gap:12px;align-items:center;flex-wrap:wrap;margin-top:12px}
.muted{color:#57606a}
.badge{display:inline-block;padding:1px 8px;border-radius:10px;font-size:12px;border:1px solid transparent;white-space:nowrap}
.st-下書き{background:#eef0f3;color:#3d444d}
.st-申請中{background:#fff4d6;color:#6b4b00}
.st-上長承認済{background:#ddf4ff;color:#0a4a7a}
.st-経理承認済,.st-承認済{background:#dafbe1;color:#1a5d2b}
.st-差戻し{background:#ffebe9;color:#8c1d18}
.st-取消{background:#eef0f3;color:#6e7781;text-decoration:line-through}
.badge.resigned{background:#3d444d;color:#fff}
.badge.escalated{background:#8250df;color:#fff}
.flash{position:fixed;right:24px;top:72px;background:#1a7f37;color:#fff;padding:12px 18px;border-radius:8px;box-shadow:0 4px 12px rgba(0,0,0,.15);z-index:50}
.flash.error{background:#b3261e}
.alert{border:1px solid #b3261e;background:#fff5f5;color:#8c1d18;padding:10px 14px;border-radius:6px;margin-bottom:14px}
.notice{border:1px solid #d4a72c;background:#fff8e5;padding:10px 14px;border-radius:6px;margin-bottom:14px}
.filters{display:flex;gap:12px;align-items:flex-end;flex-wrap:wrap;margin-bottom:12px}
.row-actions{display:flex;gap:12px}
.icon-btn{width:44px;height:44px;padding:0;display:inline-flex;align-items:center;justify-content:center;flex-direction:column;font-size:11px;line-height:1.1}
.row-actions.tight{gap:0}
.row-actions.tight .icon-btn{width:16px;height:16px;font-size:11px;border:0;background:none;padding:0}
.datepicker{position:relative;display:inline-block}
.dp-display{border:1px solid #8c959f;border-radius:6px;padding:7px 9px;min-width:240px;background:#fff;cursor:pointer}
.dp-pop{position:absolute;top:42px;left:0;background:#fff;border:1px solid #8c959f;border-radius:6px;padding:8px;z-index:30;width:260px}
.dp-pop .dp-head{display:flex;justify-content:space-between;margin-bottom:6px}
.dp-pop .dp-grid{display:grid;grid-template-columns:repeat(7,1fr);gap:2px;text-align:center}
.dp-pop .dp-grid div{padding:4px 0;cursor:pointer;border-radius:4px}
.dp-pop .dp-grid div:hover{background:#fff1e0}
.legend{display:flex;gap:16px;flex-wrap:wrap;margin:8px 0}
.legend span.sw{display:inline-block;width:14px;height:14px;border-radius:3px;vertical-align:middle;margin-right:4px;border:1px solid #8c959f}
.help-body h2{font-size:17px}
.sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}
body.a11y-bad .muted,body.a11y-bad .help,body.a11y-bad .hint{color:#c8c8c8 !important}
body.a11y-bad input::placeholder{color:#d6d6d6}
body.a11y-bad th{color:#9a9a9a}
`;
