import { useEffect, useMemo, useRef, useState } from "react";
import API from "./api";

// ===================== RESERVAS DE CANCHAS (pagina publica) =====================
// La ve cualquiera en ...?reservas=<nombre>. No usa la sesion de Lumiere.
// Pensada para el celular: dia -> hora -> cancha -> nombre y celular, y listo.
// Los horarios salen de la misma agenda de Lumiere (si alguien lo reserva en el complejo,
// deja de estar libre acá) y el servidor vuelve a revisar que siga libre al reservar.

const DIAS = ["Dom", "Lun", "Mar", "Mié", "Jue", "Vie", "Sáb"];
const DIAS_L = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];
const MESES = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];
const plata = (n) => "$" + Math.round(parseFloat(n) || 0).toLocaleString("es-AR");
const fechaD = (iso) => new Date(iso.slice(0, 10) + "T12:00:00");
const diaLargo = (iso) => { const d = fechaD(iso); return DIAS_L[d.getDay()] + " " + d.getDate() + " de " + MESES[d.getMonth()]; };
const hoyISO = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/Argentina/Buenos_Aires" });
const senaDe = (c, precio) => { const s = c && c.sena; if (!s || !(precio > 0)) return 0; return Math.min(precio, Math.round(s.tipo === "monto" ? s.valor : precio * s.valor / 100)); };
// Número para WhatsApp (wa.me): con 549 adelante y sin el 0 ni el 15 de Argentina.
// "2964 15-555111", "02964 555111", "+54 9 2964 555111" → 5492964555111
export const numeroWhatsapp = (tel) => {
  const crudo = String(tel || "").replace(/\D/g, "");
  let n = crudo.replace(/^00/, "");
  if (!n) return "";
  if (n.startsWith("54")) { n = n.slice(2); if (n.startsWith("9")) n = n.slice(1); }
  n = n.replace(/^0/, "");
  if (n.length === 12) for (const a of n.startsWith("11") ? [2] : [3, 4, 2]) if (n.slice(a, a + 2) === "15") { n = n.slice(0, a) + n.slice(a + 2); break; }
  return n.length === 10 ? "549" + n : crudo;
};
const guardadas = (slug) => { try { return JSON.parse(localStorage.getItem("rv_mias_" + slug) || "[]"); } catch (e) { return []; } };
const guardar = (slug, lista) => { try { localStorage.setItem("rv_mias_" + slug, JSON.stringify(lista.slice(0, 10))); } catch (e) { /* sin storage */ } };

const CSS = `
.rv{--c:#16a34a;--a:#ff6b35;--c2:color-mix(in srgb,var(--c) 70%,#000);--suave:color-mix(in srgb,var(--c) 12%,#fff);min-height:100vh;background:#f4f6f5;color:#0f1a14;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;-webkit-tap-highlight-color:transparent;padding-bottom:120px;overflow-x:hidden;text-align:left}
.rv *{box-sizing:border-box}
.rv button{font-family:inherit;cursor:pointer;-webkit-tap-highlight-color:transparent}
.rv-hero{position:relative;overflow:hidden;color:#fff;text-align:center;padding:26px 16px 58px;background:radial-gradient(120% 90% at 100% 0%,color-mix(in srgb,var(--c) 60%,#fff) 0%,var(--c) 45%,var(--c2) 100%)}
.rv-hero.foto{background:linear-gradient(180deg,color-mix(in srgb,var(--c2) 55%,transparent) 0%,color-mix(in srgb,var(--c2) 80%,transparent) 70%,var(--c2) 100%),var(--portada) center/cover no-repeat}
.rv-hero.foto .rv-lineas{display:none}
.rv-pelota.emoji{background:none;box-shadow:none;font-size:84px;line-height:96px;text-align:center;filter:drop-shadow(0 14px 18px rgba(0,0,0,.35))}
.rv-pelota.emoji::before,.rv-pelota.emoji::after{display:none}
.rv-hero svg.rv-lineas{position:absolute;inset:0;width:100%;height:100%;opacity:.16;pointer-events:none}
.rv-pelota{position:absolute;right:-18px;top:18px;width:96px;height:96px;border-radius:50%;background:radial-gradient(circle at 35% 30%,#f4ff9a,#d4f000 55%,#a9c200);box-shadow:inset -8px -10px 18px rgba(0,0,0,.18),0 14px 30px -10px rgba(0,0,0,.45);animation:rvBota 3.2s cubic-bezier(.5,0,.5,1) infinite;opacity:.95}
.rv-pelota::before,.rv-pelota::after{content:"";position:absolute;inset:8px;border-radius:50%;border:3px solid rgba(255,255,255,.85);clip-path:inset(0 52% 0 0)}
.rv-pelota::after{clip-path:inset(0 0 0 52%);transform:scaleX(-1)}
@keyframes rvBota{0%,100%{transform:translateY(0) rotate(0)}50%{transform:translateY(16px) rotate(40deg)}}
.rv-in{max-width:560px;margin:0 auto;position:relative}
.rv-logo{width:62px;height:62px;border-radius:18px;background:#fff;object-fit:contain;padding:6px;box-shadow:0 10px 24px -10px rgba(0,0,0,.45)}
.rv-logo-txt{width:62px;height:62px;border-radius:18px;background:rgba(255,255,255,.22);display:inline-flex;align-items:center;justify-content:center;font-size:30px;backdrop-filter:blur(6px)}
.rv-hero h1{color:#fff;text-shadow:0 2px 14px rgba(0,0,0,.18);margin:14px 0 4px;font-size:27px;line-height:1.1;font-weight:900;letter-spacing:-.02em;animation:rvSube .6s cubic-bezier(.2,.8,.2,1) both}
.rv-hero p{margin:0 auto;color:#fff;font-size:14.5px;opacity:.92;line-height:1.4;max-width:420px;animation:rvSube .6s .08s cubic-bezier(.2,.8,.2,1) both}
.rv-dir{display:inline-flex;gap:6px;align-items:center;margin-top:12px;background:rgba(255,255,255,.18);border:1px solid rgba(255,255,255,.25);border-radius:999px;padding:6px 12px;font-size:12.5px;font-weight:700;text-decoration:none;color:#fff;backdrop-filter:blur(6px);animation:rvSube .6s .14s cubic-bezier(.2,.8,.2,1) both}
.rv-cuerpo{max-width:560px;margin:-36px auto 0;padding:0 14px;position:relative}
.rv-card{background:#fff;border-radius:22px;padding:16px;box-shadow:0 1px 0 rgba(0,0,0,.03),0 12px 30px -18px rgba(0,40,20,.35);margin-bottom:14px;animation:rvSube .5s cubic-bezier(.2,.8,.2,1) both}
.rv-paso{display:flex;align-items:center;gap:10px;margin:0 0 12px;font-size:16.5px;font-weight:900;letter-spacing:-.01em}
.rv-paso i{font-style:normal;width:26px;height:26px;border-radius:50%;background:var(--c);color:#fff;display:inline-flex;align-items:center;justify-content:center;font-size:13px;font-weight:900;flex-shrink:0;box-shadow:0 4px 10px -4px var(--c)}
.rv-paso small{margin-left:auto;font-size:12px;font-weight:700;color:#6b7a72}
.rv-dias{display:flex;gap:8px;overflow-x:auto;scroll-snap-type:x mandatory;padding:2px 2px 6px;margin:0 -2px;scrollbar-width:none}
.rv-dias::-webkit-scrollbar{display:none}
.rv-dia{scroll-snap-align:start;flex:0 0 64px;border:1.5px solid #e3e9e5;background:#fff;border-radius:16px;padding:9px 0 10px;text-align:center;color:#0f1a14;transition:transform .25s cubic-bezier(.3,1.6,.5,1),background .2s,border-color .2s,box-shadow .2s}
.rv-dia span{display:block;font-size:11.5px;font-weight:800;text-transform:uppercase;letter-spacing:.06em;color:#6b7a72}
.rv-dia b{display:block;font-size:22px;font-weight:900;line-height:1.15;margin:2px 0 0}
.rv-dia em{display:block;font-style:normal;font-size:10.5px;color:#8a978f;font-weight:700}
.rv-dia:active{transform:scale(.92)}
.rv-dia.on{background:var(--c);border-color:var(--c);color:#fff;transform:translateY(-2px);box-shadow:0 10px 20px -10px var(--c)}
.rv-dia.on span,.rv-dia.on em{color:rgba(255,255,255,.9)}
.rv-dia:disabled{opacity:.45;background:repeating-linear-gradient(135deg,#fff 0 6px,#f1f4f2 6px 8px)}
.rv-dia:disabled em{color:#c0392b}
.rv-horas{display:grid;grid-template-columns:repeat(auto-fill,minmax(84px,1fr));gap:8px}
.rv-hora{position:relative;border:1.5px solid #e3e9e5;background:#fff;border-radius:14px;padding:11px 4px 9px;font-size:16.5px;font-weight:900;color:#0f1a14;transition:transform .25s cubic-bezier(.3,1.6,.5,1),background .2s,border-color .2s,box-shadow .2s;animation:rvPop .4s cubic-bezier(.3,1.5,.5,1) both;animation-delay:calc(var(--i) * 22ms)}
.rv-hora small{display:block;font-size:10.5px;font-weight:700;color:#3f9b62;margin-top:1px}
.rv-hora:active{transform:scale(.9)}
.rv-hora.on{background:var(--c);border-color:var(--c);color:#fff;box-shadow:0 10px 20px -10px var(--c);transform:translateY(-2px)}
.rv-hora.on small{color:rgba(255,255,255,.9)}
.rv-hora:disabled{background:#f5f7f6;color:#b8c2bc;border-style:dashed;cursor:not-allowed}
.rv-hora:disabled small{color:#c5cdc8}
.rv-hora.ultimo::after{content:"¡Último!";position:absolute;top:-8px;right:-4px;background:var(--a);color:#fff;font-size:9.5px;font-weight:900;padding:2px 6px;border-radius:999px;box-shadow:0 4px 10px -4px var(--a)}
.rv-esqueleto{height:52px;border-radius:14px;background:linear-gradient(90deg,#eef2ef 25%,#f8faf9 50%,#eef2ef 75%);background-size:200% 100%;animation:rvBrillo 1.1s linear infinite}
@keyframes rvBrillo{0%{background-position:100% 0}100%{background-position:-100% 0}}
.rv-vacio{text-align:center;padding:18px 8px;color:#6b7a72;font-size:14px}
.rv-vacio b{display:block;font-size:30px;margin-bottom:6px}
.rv-canchas{display:grid;gap:10px}
.rv-cancha{display:flex;align-items:center;gap:12px;text-align:left;border:1.5px solid #e3e9e5;background:#fff;border-radius:18px;padding:12px 14px;color:#0f1a14;transition:transform .25s cubic-bezier(.3,1.6,.5,1),border-color .2s,box-shadow .2s,background .2s;animation:rvSube .4s cubic-bezier(.2,.8,.2,1) both;animation-delay:calc(var(--i) * 60ms)}
.rv-cancha:active{transform:scale(.97)}
.rv-mini{width:52px;height:40px;border-radius:9px;flex-shrink:0;position:relative;background:linear-gradient(180deg,#2f7dd1,#2365ad);box-shadow:inset 0 0 0 2px rgba(255,255,255,.75)}
.rv-mini::before{content:"";position:absolute;left:50%;top:3px;bottom:3px;width:2px;margin-left:-1px;background:rgba(255,255,255,.85)}
.rv-mini::after{content:"";position:absolute;left:3px;right:3px;top:50%;height:1.5px;background:rgba(255,255,255,.55)}
.rv-cancha .rv-cn{flex:1;min-width:0;color:#0f1a14}
.rv-cancha b{display:block;font-size:16px;font-weight:900}
.rv-cancha .rv-cn>span{display:block;font-size:12.5px;color:#6b7a72;margin-top:1px}
.rv-cancha .rv-pr{font-weight:900;font-size:15.5px;white-space:nowrap;color:#0f1a14}
.rv-tilde{width:24px;height:24px;border-radius:50%;border:2px solid #d4ddd7;flex-shrink:0;display:flex;align-items:center;justify-content:center;transition:all .25s cubic-bezier(.3,1.6,.5,1)}
.rv-cancha.on{border-color:var(--c);background:var(--suave);box-shadow:0 10px 22px -14px var(--c)}
.rv-cancha.on .rv-tilde{background:var(--c);border-color:var(--c);transform:scale(1.12)}
.rv-tilde svg{width:14px;height:14px;stroke:#fff;stroke-width:3.5;fill:none;stroke-dasharray:20;stroke-dashoffset:20;transition:stroke-dashoffset .3s .05s}
.rv-cancha.on .rv-tilde svg{stroke-dashoffset:0}
.rv-barra{position:fixed;left:0;right:0;bottom:0;z-index:20;padding:10px 14px calc(12px + env(safe-area-inset-bottom));background:rgba(255,255,255,.88);backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);border-top:1px solid rgba(0,0,0,.06);transform:translateY(110%);transition:transform .45s cubic-bezier(.2,1.2,.3,1)}
.rv-barra.on{transform:none}
.rv-barra-in{max-width:560px;margin:0 auto;display:flex;align-items:center;gap:12px}
.rv-res{flex:1;min-width:0;font-size:13px;color:#3d4a43;line-height:1.3}
.rv-res b{display:block;font-size:15.5px;color:#0f1a14;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.rv-btn{position:relative;overflow:hidden;border:none;border-radius:16px;padding:15px 22px;font-size:16px;font-weight:900;color:#fff;background:linear-gradient(135deg,color-mix(in srgb,var(--c) 85%,#fff),var(--c) 45%,var(--c2));box-shadow:0 12px 24px -12px var(--c2),inset 0 1px 0 rgba(255,255,255,.35);transition:transform .2s cubic-bezier(.3,1.6,.5,1),filter .2s;white-space:nowrap}
.rv-btn:active{transform:scale(.95)}
.rv-btn:disabled{filter:grayscale(.6) opacity(.7)}
.rv-btn.ancho{width:100%}
.rv-btn::after{content:"";position:absolute;top:0;bottom:0;left:-70%;width:45%;background:linear-gradient(100deg,transparent,rgba(255,255,255,.45),transparent);transform:skewX(-20deg);animation:rvBarre 3.4s ease-in-out infinite}
@keyframes rvBarre{0%,60%{left:-70%}100%{left:140%}}
.rv-btn2{border:1.5px solid #e3e9e5;background:#fff;border-radius:14px;padding:13px 14px;font-size:14.5px;font-weight:800;color:#0f1a14;display:flex;align-items:center;justify-content:center;gap:7px;text-decoration:none;transition:transform .2s cubic-bezier(.3,1.6,.5,1)}
.rv-btn2:active{transform:scale(.95)}
.rv-btn2.wa{background:#25d366;border-color:#25d366;color:#fff}
.rv-velo{position:fixed;inset:0;z-index:40;background:rgba(10,20,14,.45);backdrop-filter:blur(3px);animation:rvFunde .25s both}
.rv-hoja{position:fixed;left:0;right:0;bottom:0;z-index:41;background:#fff;border-radius:26px 26px 0 0;padding:10px 18px calc(18px + env(safe-area-inset-bottom));max-height:92vh;overflow-y:auto;animation:rvHoja .45s cubic-bezier(.2,1.1,.3,1) both;box-shadow:0 -20px 40px -20px rgba(0,0,0,.3)}
.rv-hoja-in{max-width:520px;margin:0 auto}
.rv-tirador{width:42px;height:5px;border-radius:9px;background:#dde3df;margin:0 auto 14px}
.rv-hoja h2{margin:0 0 4px;font-size:21px;font-weight:900;letter-spacing:-.01em}
.rv-resumen{display:flex;gap:12px;align-items:center;background:var(--suave);border-radius:16px;padding:12px 14px;margin:12px 0 16px}
.rv-resumen .rv-ic{width:42px;height:42px;border-radius:12px;background:var(--c);color:#fff;display:flex;align-items:center;justify-content:center;font-size:21px;flex-shrink:0}
.rv-resumen b{display:block;font-size:15px}.rv-resumen span{font-size:13px;color:#3d4a43}
.rv-campo{display:block;margin-bottom:12px}
.rv-campo span{display:block;font-size:12.5px;font-weight:800;color:#3d4a43;margin:0 0 6px 2px}
.rv-campo input{width:100%;border:1.5px solid #e3e9e5;border-radius:14px;padding:14px;font-size:16.5px;font-family:inherit;color:#0f1a14;background:#fafcfb;outline:none;transition:border-color .2s,box-shadow .2s,background .2s}
.rv-campo input:focus{border-color:var(--c);background:#fff;box-shadow:0 0 0 4px color-mix(in srgb,var(--c) 18%,transparent)}
.rv-error{background:#fff1f0;color:#b42318;border-radius:12px;padding:10px 12px;font-size:13.5px;font-weight:700;margin-bottom:12px;animation:rvSacude .4s both}
.rv-letra{font-size:12px;color:#7a877f;text-align:center;margin-top:10px;line-height:1.4}
.rv-giro{display:inline-block;width:18px;height:18px;border:2.5px solid rgba(255,255,255,.4);border-top-color:#fff;border-radius:50%;animation:rvGira .7s linear infinite;vertical-align:-3px}
@keyframes rvGira{to{transform:rotate(360deg)}}
.rv-ok{text-align:center;padding:8px 0 4px}
.rv-check{width:92px;height:92px;margin:6px auto 12px;border-radius:50%;background:var(--c);display:flex;align-items:center;justify-content:center;box-shadow:0 16px 34px -14px var(--c);animation:rvPop .6s cubic-bezier(.3,1.6,.5,1) both}
.rv-check svg{width:46px;height:46px;stroke:#fff;stroke-width:4;fill:none;stroke-linecap:round;stroke-linejoin:round;stroke-dasharray:60;stroke-dashoffset:60;animation:rvTraza .5s .35s ease-out forwards}
@keyframes rvTraza{to{stroke-dashoffset:0}}
.rv-ok h2{font-size:24px}
.rv-ticket{position:relative;margin:16px 0;border-radius:18px;background:linear-gradient(135deg,var(--suave),#fff);border:1.5px dashed color-mix(in srgb,var(--c) 45%,#fff);padding:14px 16px;text-align:left}
.rv-ticket .rv-fila{display:flex;justify-content:space-between;gap:10px;padding:5px 0;font-size:14px}
.rv-ticket .rv-fila span{color:#6b7a72}.rv-ticket .rv-fila b{text-align:right}
.rv-codigo{font-family:ui-monospace,Menlo,monospace;letter-spacing:.18em;font-size:17px;color:var(--c2)}
.rv-acc{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:4px}
.rv-acc>:only-child{grid-column:1/-1}
.rv-confeti{position:fixed;inset:0;pointer-events:none;z-index:50;overflow:hidden}
.rv-confeti i{position:absolute;top:-20px;width:10px;height:14px;border-radius:3px;animation:rvCae var(--d) cubic-bezier(.3,.6,.6,1) var(--r) forwards;opacity:0}
.rv-confeti i.bola{width:13px;height:13px;border-radius:50%;background:radial-gradient(circle at 35% 30%,#f4ff9a,#d4f000 60%,#a9c200)!important}
@keyframes rvCae{0%{opacity:1;transform:translate(0,0) rotate(0)}100%{opacity:1;transform:translate(var(--x),110vh) rotate(var(--g))}}
.rv-mias{display:flex;gap:10px;overflow-x:auto;scrollbar-width:none;padding:2px}
.rv-mias::-webkit-scrollbar{display:none}
.rv-mia{flex:0 0 auto;display:flex;gap:10px;align-items:center;text-align:left;border:none;border-radius:16px;padding:10px 14px;background:var(--suave);color:#0f1a14}
.rv-mia b{display:block;font-size:14px}.rv-mia span{font-size:12px;color:#3d4a43}
.rv-sena{border-radius:16px;padding:12px 14px;margin:0 0 14px;text-align:left;font-size:13.5px;line-height:1.4;background:#fff8e6;border:1.5px solid #ffe2a3;color:#5b4300}
.rv-sena b{font-size:15px}
.rv-sena.ok{background:#eafaf0;border-color:#b6ebc9;color:#14532d}
.rv-reloj{display:inline-block;font-variant-numeric:tabular-nums;font-weight:900;background:#ffecb8;border-radius:8px;padding:1px 7px;margin-left:4px}
.rv-alias{display:flex;gap:8px;align-items:center;background:#fff;border-radius:12px;padding:10px 12px;margin-top:8px;border:1px solid #f0e2bd;white-space:pre-line;font-weight:700;color:#0f1a14}
.rv-alias span{flex:1;min-width:0;word-break:break-word}
.rv-copiar{border:none;background:var(--c);color:#fff;font-weight:900;font-size:12.5px;border-radius:10px;padding:8px 10px;flex-shrink:0;transition:transform .2s cubic-bezier(.3,1.6,.5,1)}
.rv-copiar:active{transform:scale(.9)}
.rv-chip-sena{display:inline-flex;gap:5px;align-items:center;margin-top:8px;margin-left:6px;background:rgba(255,255,255,.18);border:1px solid rgba(255,255,255,.25);border-radius:999px;padding:6px 12px;font-size:12.5px;font-weight:700;color:#fff}
.rv-pie{text-align:center;color:#98a59d;font-size:12px;margin:22px 0 10px}
.rv-cargando{min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f4f6f5}
.rv-cargando .rv-pelota{position:static;animation:rvBota 1s cubic-bezier(.5,0,.5,1) infinite}
@keyframes rvSube{from{opacity:0;transform:translateY(14px)}to{opacity:1;transform:none}}
@keyframes rvPop{0%{opacity:0;transform:scale(.6)}100%{opacity:1;transform:scale(1)}}
@keyframes rvFunde{from{opacity:0}to{opacity:1}}
@keyframes rvHoja{from{transform:translateY(100%)}to{transform:none}}
@keyframes rvSacude{0%,100%{transform:none}20%,60%{transform:translateX(-6px)}40%,80%{transform:translateX(6px)}}
@media (min-width:700px){.rv-hero{padding:40px 16px 70px}.rv-hero h1{font-size:34px}.rv-hoja{left:50%;right:auto;bottom:50%;transform:translate(-50%,50%);width:min(480px,94vw);border-radius:26px;animation:rvFunde .25s both}.rv-tirador{display:none}}
@media (prefers-reduced-motion:reduce){.rv *,.rv *::before,.rv *::after{animation-duration:.01ms!important;animation-iteration-count:1!important;transition-duration:.01ms!important}}
`;

const Lineas = () => (
  <svg className="rv-lineas" viewBox="0 0 400 220" preserveAspectRatio="none" aria-hidden="true">
    <g fill="none" stroke="#fff" strokeWidth="2.2">
      <rect x="20" y="20" width="360" height="180" rx="4" />
      <line x1="200" y1="20" x2="200" y2="200" strokeWidth="3" />
      <line x1="95" y1="20" x2="95" y2="200" /><line x1="305" y1="20" x2="305" y2="200" />
      <line x1="95" y1="110" x2="305" y2="110" />
    </g>
  </svg>
);
const Tilde = () => <svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>;

function Confeti({ color, acento, futbol }) {
  const piezas = useMemo(() => Array.from({ length: 46 }, (_, i) => ({
    left: Math.random() * 100, x: (Math.random() - .5) * 160 + "px", g: (Math.random() * 720 - 360) + "deg",
    d: (1.6 + Math.random() * 1.4) + "s", r: (Math.random() * .35) + "s", bola: i % 6 === 0,
    c: [color, "#ffd23f", "#ffffff", acento || "#ff6b35", "#0ea5e9"][i % 5],
  })), [color, acento]);
  return <div className="rv-confeti" aria-hidden="true">{piezas.map((p, i) => <i key={i} className={p.bola && !futbol ? "bola" : ""} style={{ left: p.left + "%", background: p.c, "--x": p.x, "--g": p.g, "--d": p.d, "--r": p.r }} />)}</div>;
}

// Archivo de calendario (.ics) para agendar el turno en el celular
function bajarCalendario(r, titulo, direccion) {
  const f = (s) => s.replace(/[-:]/g, "").slice(0, 13) + "00";
  const ics = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Lumiere//Reservas//ES", "BEGIN:VEVENT", "UID:" + r.codigo + "@lumiere",
    "DTSTART;TZID=America/Argentina/Buenos_Aires:" + f(r.inicio), "DTEND;TZID=America/Argentina/Buenos_Aires:" + f(r.fin),
    "SUMMARY:🎾 " + r.cancha + " · " + titulo, direccion ? "LOCATION:" + direccion.replace(/[,;]/g, " ") : "", "DESCRIPTION:Reserva " + r.codigo,
    "BEGIN:VALARM", "TRIGGER:-PT2H", "ACTION:DISPLAY", "DESCRIPTION:Tenés cancha en 2 horas", "END:VALARM", "END:VEVENT", "END:VCALENDAR"].filter(Boolean).join("\r\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([ics], { type: "text/calendar" }));
  a.download = "reserva-" + r.codigo + ".ics"; document.body.appendChild(a); a.click(); a.remove();
}

export default function ReservasPublica({ slug }) {
  const base = (API.defaults.baseURL || "") + "/reservas-publica/" + encodeURIComponent(slug);
  const [c, setC] = useState(null);
  const [error, setError] = useState("");
  const [dia, setDia] = useState("");
  const [disp, setDisp] = useState(null);
  const [hora, setHora] = useState("");
  const [cancha, setCancha] = useState(null);
  const [hoja, setHoja] = useState(false);
  const [datos, setDatos] = useState(() => { try { return JSON.parse(localStorage.getItem("rv_datos") || "{}"); } catch (e) { return {}; } });
  const [enviando, setEnviando] = useState(false);
  const [errForm, setErrForm] = useState("");
  const [hecha, setHecha] = useState(null); // reserva confirmada (o la que se abre desde "Mis reservas")
  const [mias, setMias] = useState(() => guardadas(slug));
  const horasRef = useRef(null), canchasRef = useRef(null);
  const [ahora, setAhora] = useState(Date.now());
  const [copiado, setCopiado] = useState(false);
  // Mientras la seña está pendiente: reloj y, cada pocos segundos, ver si ya se pagó
  useEffect(() => {
    if (!hecha || hecha.sena_estado !== "pendiente") return;
    const t1 = setInterval(() => setAhora(Date.now()), 1000);
    const t2 = setInterval(() => { if (document.hidden) return; fetch(base + "/reserva/" + hecha.codigo).then(r => r.ok ? r.json() : null).then(x => { if (x && (x.sena_estado !== "pendiente" || x.estado !== hecha.estado)) { setHecha({ ...x, vista: x.sena_estado !== "pagada" }); if (x.sena_estado === "pagada") { try { navigator.vibrate && navigator.vibrate([30, 40, 60]); } catch (e) { /* nada */ } } cargarTurnos(dia); } }).catch(() => {}); }, hecha.sena_medio === "mp" ? 4000 : 15000);
    return () => { clearInterval(t1); clearInterval(t2); };
  }, [hecha && hecha.codigo, hecha && hecha.sena_estado]);

  useEffect(() => {
    fetch(base).then(r => r.json().then(d => ({ ok: r.ok, d }))).then(({ ok, d }) => {
      if (!ok) throw new Error(d.error || "No encontramos este complejo");
      setC(d); setDia(d.dias.find(x => !(d.cerrados || []).includes(x)) || d.dias[0]); document.title = "Reservá · " + d.titulo;
    }).catch(e => setError(e.message || "No se pudo cargar"));
    // Link directo a una reserva (?reservas=...&r=CODIGO)
    const q = new URLSearchParams(window.location.search), cod = q.get("r");
    // Vuelve de pagar la seña con Mercado Pago: si ya está aprobada, festejo
    const aprobado = q.get("status") === "approved" || q.get("collection_status") === "approved";
    if (cod) fetch(base + "/reserva/" + encodeURIComponent(cod)).then(r => r.ok ? r.json() : null).then(x => x && setHecha({ ...x, vista: !(aprobado && x.sena_estado === "pagada") })).catch(() => {});
  }, [slug]);

  const cargarTurnos = (d) => {
    setDisp(null);
    return fetch(base + "/turnos?fecha=" + d).then(r => r.json()).then(x => setDisp(x)).catch(() => setDisp({ canchas: [] }));
  };
  useEffect(() => { if (dia) { setHora(""); setCancha(null); cargarTurnos(dia); } }, [dia]);
  // Cada minuto se actualiza (si alguien reserva desde el complejo, deja de aparecer libre)
  useEffect(() => { if (!dia) return; const t = setInterval(() => { if (!document.hidden && !hoja) fetch(base + "/turnos?fecha=" + dia).then(r => r.json()).then(setDisp).catch(() => {}); }, 60000); return () => clearInterval(t); }, [dia, hoja]);

  // Horarios del dia: cada hora con cuantas canchas libres tiene
  const horas = useMemo(() => {
    if (!disp) return [];
    const m = new Map();
    disp.canchas.forEach(k => k.turnos.forEach(t => { const x = m.get(t.hora) || { hora: t.hora, inicio: t.inicio, libres: 0 }; if (t.libre) x.libres++; m.set(t.hora, x); }));
    return [...m.values()].sort((a, b) => a.inicio.localeCompare(b.inicio));
  }, [disp]);
  const canchasHora = useMemo(() => !disp || !hora ? [] : disp.canchas.map(k => { const t = k.turnos.find(t => t.hora === hora); return { ...k, t, precio: t && t.precio !== undefined ? t.precio : k.precio }; }).filter(k => k.t && k.t.libre), [disp, hora]);
  const elegido = hora && cancha ? canchasHora.find(k => k.id === cancha) : null;

  const elegirHora = (h) => {
    setHora(h); setCancha(null);
    const libres = disp.canchas.filter(k => (k.turnos.find(t => t.hora === h) || {}).libre);
    if (libres.length === 1) setCancha(libres[0].id);
    setTimeout(() => { try { canchasRef.current && canchasRef.current.scrollIntoView({ behavior: "smooth", block: "center" }); } catch (e) { /* nada */ } }, 120);
  };

  const reservar = async () => {
    setErrForm("");
    const nombre = String(datos.nombre || "").trim(), tel = String(datos.telefono || "").trim();
    if (nombre.length < 2) return setErrForm("Escribí tu nombre");
    if (tel.replace(/\D/g, "").length < 8) return setErrForm("Escribí tu celular con código de área (ej: 2964 123456)");
    setEnviando(true);
    try {
      const r = await fetch(base + "/reservar", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cancha_id: elegido.id, inicio: elegido.t.inicio, nombre, telefono: tel, volver_a: window.location.href }) });
      const d = await r.json();
      if (!r.ok) { setErrForm(d.error || "No se pudo reservar"); if (d.ocupado) { cargarTurnos(dia); setHora(""); setCancha(null); setTimeout(() => setHoja(false), 1400); } return; }
      try { localStorage.setItem("rv_datos", JSON.stringify({ nombre, telefono: tel })); } catch (e) { /* sin storage */ }
      const x = await fetch(base + "/reserva/" + d.codigo).then(z => z.json());
      const lista = [{ codigo: d.codigo, inicio: x.inicio, cancha: x.cancha }, ...mias.filter(m => m.codigo !== d.codigo)];
      guardar(slug, lista); setMias(lista);
      // Seña con Mercado Pago: se va a pagar y vuelve a esta página con su reserva
      if (d.link_pago) { window.location.href = d.link_pago; return; }
      setHoja(false); setHecha(x); setHora(""); setCancha(null); cargarTurnos(dia);
      try { navigator.vibrate && navigator.vibrate([30, 40, 60]); } catch (e) { /* nada */ }
    } catch (e) { setErrForm("No hay conexión. Probá de nuevo."); }
    finally { setEnviando(false); }
  };
  const cancelar = async () => {
    if (!window.confirm("¿Cancelar la reserva? La cancha queda libre para otra persona.")) return;
    const r = await fetch(base + "/reserva/" + hecha.codigo + "/cancelar", { method: "POST" });
    const d = await r.json();
    if (!r.ok) return alert(d.error || "No se pudo cancelar");
    setHecha({ ...d, vista: true }); cargarTurnos(dia);
  };

  if (error) return <div className="rv rv-cargando"><style>{CSS}</style><div style={{ textAlign: "center", padding: 24 }}><div style={{ fontSize: 44 }}>🎾</div><p style={{ fontWeight: 700 }}>{error}</p></div></div>;
  if (!c) return <div className="rv rv-cargando"><style>{CSS}</style><div className="rv-pelota" /></div>;

  const img = (u) => /^imagen\//.test(u) ? base + "/" + u : u;
  const emoji = c.deporte === "futbol" ? "⚽" : c.deporte === "otro" ? "🏟️" : "🎾";
  const hoy = hoyISO(), manana = (() => { const d = fechaD(hoy); d.setDate(d.getDate() + 1); return d.toLocaleDateString("en-CA"); })();
  const waLink = (txt) => "https://wa.me/" + numeroWhatsapp(c.whatsapp) + "?text=" + encodeURIComponent(txt);
  const proximas = mias.filter(m => m.inicio && m.inicio.slice(0, 10) >= hoy).slice(0, 4);

  return (
    <div className="rv" style={{ "--c": c.color, "--a": c.acento || "#ff6b35", ...(c.portada ? { "--portada": "url(" + img(c.portada) + ")" } : {}) }}>
      <style>{CSS}</style>
      <header className={"rv-hero" + (c.portada ? " foto" : "")}>
        <Lineas />{c.deporte === "futbol" ? <div className="rv-pelota emoji" aria-hidden="true">⚽</div> : c.deporte !== "otro" && <div className="rv-pelota" aria-hidden="true" />}
        <div className="rv-in">
          {c.logo ? <img className="rv-logo" src={img(c.logo)} alt={c.titulo} /> : <span className="rv-logo-txt" aria-hidden="true">{emoji}</span>}
          <h1>{c.titulo}</h1>
          <p>{c.mensaje || "Elegí día, horario y cancha. Reservás en segundos."}</p>
          {c.sena && <span className="rv-chip-sena">💳 Reservás con seña{c.sena.modo === "mp" ? " por Mercado Pago" : ""}</span>}
          {c.direccion && <a className="rv-dir" href={"https://www.google.com/maps/search/?api=1&query=" + encodeURIComponent(c.titulo + ", " + c.direccion)} target="_blank" rel="noopener">📍 {c.direccion}</a>}
        </div>
      </header>

      <main className="rv-cuerpo">
        {proximas.length > 0 && <section className="rv-card">
          <div className="rv-paso">🎟️ Tus reservas</div>
          <div className="rv-mias">{proximas.map(m => <button key={m.codigo} className="rv-mia" onClick={() => fetch(base + "/reserva/" + m.codigo).then(r => r.ok ? r.json() : null).then(x => x && setHecha({ ...x, vista: true }))}><span style={{ fontSize: 22 }}>{emoji}</span><span><b>{diaLargo(m.inicio)}</b><span>{m.inicio.slice(11, 16)} · {m.cancha}</span></span></button>)}</div>
        </section>}

        <section className="rv-card">
          <div className="rv-paso"><i>1</i>¿Qué día jugás?</div>
          <div className="rv-dias" role="radiogroup" aria-label="Día">
            {c.dias.map(d => { const f = fechaD(d); return (
              <button key={d} role="radio" aria-checked={dia === d} disabled={(c.cerrados || []).includes(d)} className={"rv-dia" + (dia === d ? " on" : "")} onClick={() => setDia(d)}>
                <span>{d === hoy ? "Hoy" : d === manana ? "Mañ" : DIAS[f.getDay()]}</span><b>{f.getDate()}</b><em>{(c.cerrados || []).includes(d) ? "Cerrado" : MESES[f.getMonth()]}</em>
              </button>); })}
          </div>
        </section>

        <section className="rv-card" ref={horasRef} key={"h" + dia}>
          <div className="rv-paso"><i>2</i>¿A qué hora?<small>{disp ? (disp.duracion < 60 ? disp.duracion + " min" : Math.floor(disp.duracion / 60) + " h" + (disp.duracion % 60 ? " " + (disp.duracion % 60) : "")) : ""}</small></div>
          {!disp ? <div className="rv-horas">{Array.from({ length: 8 }, (_, i) => <div key={i} className="rv-esqueleto" />)}</div>
            : disp.cerrado ? <div className="rv-vacio"><b>🚫</b>Ese día está cerrado ({disp.cerrado}).<br />Elegí otro día.</div>
            : !horas.length || !horas.some(h => h.libres) ? <div className="rv-vacio"><b>😕</b>No quedan horarios libres este día.<br />Probá con otro día{c.whatsapp ? " o escribinos" : ""}.</div>
            : <div className="rv-horas">{horas.map((h, i) => (
              <button key={h.hora} disabled={!h.libres} className={"rv-hora" + (hora === h.hora ? " on" : "") + (h.libres === 1 && disp.canchas.length > 1 ? " ultimo" : "")} style={{ "--i": i }} onClick={() => elegirHora(h.hora)}>
                {h.hora}<small>{h.libres ? (disp.canchas.length > 1 ? h.libres + (h.libres === 1 ? " cancha" : " canchas") : "Libre") : "Ocupado"}</small>
              </button>))}</div>}
        </section>

        {hora && canchasHora.length > 0 && <section className="rv-card" ref={canchasRef}>
          <div className="rv-paso"><i>3</i>Elegí la cancha</div>
          <div className="rv-canchas" role="radiogroup" aria-label="Cancha">
            {canchasHora.map((k, i) => (
              <button key={k.id} role="radio" aria-checked={cancha === k.id} className={"rv-cancha" + (cancha === k.id ? " on" : "")} style={{ "--i": i }} onClick={() => setCancha(k.id)}>
                <span className="rv-mini" aria-hidden="true" />
                <span className="rv-cn"><b>{k.nombre}</b><span>{k.detalle || hora + " a " + k.t.inicio.slice(11, 16).replace(/^.*$/, () => { const [hh, mm] = hora.split(":").map(Number), f = hh * 60 + mm + disp.duracion; return String(Math.floor(f / 60) % 24).padStart(2, "0") + ":" + String(f % 60).padStart(2, "0"); })}</span></span>
                {k.precio > 0 && <span className="rv-pr">{plata(k.precio)}</span>}
                <span className="rv-tilde"><Tilde /></span>
              </button>))}
          </div>
        </section>}

        {c.whatsapp && <a className="rv-btn2" style={{ marginTop: 4 }} href={waLink("¡Hola! Tengo una consulta sobre las canchas " + emoji)} target="_blank" rel="noopener">💬 ¿Dudas? Escribinos</a>}
        <div className="rv-pie">Reservas online · {c.titulo}</div>
      </main>

      <div className={"rv-barra" + (elegido && !hoja ? " on" : "")}>
        <div className="rv-barra-in">
          <div className="rv-res">{elegido && <><b>{elegido.nombre} · {hora} h</b>{diaLargo(dia)}{elegido.precio > 0 ? " · " + plata(elegido.precio) : ""}</>}</div>
          <button className="rv-btn" onClick={() => { setErrForm(""); setHoja(true); }}>Reservar</button>
        </div>
      </div>

      {hoja && elegido && <>
        <div className="rv-velo" onClick={() => !enviando && setHoja(false)} />
        <div className="rv-hoja" role="dialog" aria-modal="true" aria-label="Confirmar reserva"><div className="rv-hoja-in">
          <div className="rv-tirador" />
          <h2>Último paso 🙌</h2>
          <div className="rv-resumen"><span className="rv-ic">{emoji}</span><span style={{ flex: 1 }}><b>{elegido.nombre} · {hora} h</b><span>{diaLargo(dia)} · {disp.duracion} min</span></span>{elegido.precio > 0 && <b>{plata(elegido.precio)}</b>}</div>
          {errForm && <div className="rv-error" role="alert">{errForm}</div>}
          <label className="rv-campo"><span>Tu nombre</span><input autoComplete="name" placeholder="Nombre y apellido" value={datos.nombre || ""} onChange={e => setDatos(d => ({ ...d, nombre: e.target.value }))} /></label>
          <label className="rv-campo"><span>Tu celular</span><input type="tel" inputMode="tel" autoComplete="tel" placeholder="Ej: 2964 123456" value={datos.telefono || ""} onChange={e => setDatos(d => ({ ...d, telefono: e.target.value }))} /></label>
          {senaDe(c, elegido.precio) > 0 && <div className="rv-sena"><b>💳 Seña: {plata(senaDe(c, elegido.precio))}</b><br />{c.sena.modo === "mp" ? "La pagás ahora con Mercado Pago y la cancha queda confirmada." : "La pagás por transferencia. Tenés " + c.sena.minutos + " minutos; después la cancha se libera."} El resto ({plata(elegido.precio - senaDe(c, elegido.precio))}) lo pagás en el complejo.</div>}
          <button className="rv-btn ancho" disabled={enviando} onClick={reservar}>{enviando ? <span className="rv-giro" /> : senaDe(c, elegido.precio) > 0 && c.sena.modo === "mp" ? "Pagar seña y reservar" : "Confirmar reserva"}</button>
          <div className="rv-letra">{elegido.precio > 0 && !senaDe(c, elegido.precio) ? "Pagás en el complejo. " : ""}{c.cancelar_horas ? "Podés cancelar online hasta " + c.cancelar_horas + " h antes." : ""}</div>
        </div></div>
      </>}

      {hecha && <>
        {!hecha.vista && hecha.sena_estado !== "pendiente" && hecha.estado !== "cancelado" && <Confeti color={c.color} acento={c.acento} futbol={c.deporte === "futbol"} />}
        <div className="rv-velo" onClick={() => setHecha(null)} />
        <div className="rv-hoja" role="dialog" aria-modal="true" aria-label="Tu reserva"><div className="rv-hoja-in rv-ok">
          <div className="rv-tirador" />
          {hecha.estado === "cancelado"
            ? <><div className="rv-check" style={{ background: "#9aa59f", boxShadow: "none" }}><span style={{ fontSize: 40, color: "#fff" }}>✕</span></div><h2>Reserva cancelada</h2><p style={{ color: "#6b7a72", margin: 0 }}>La cancha quedó libre. ¡Te esperamos otro día!</p></>
            : hecha.sena_estado === "pendiente" ? <><div className="rv-check" style={{ background: "#f5a524", boxShadow: "0 16px 34px -14px #f5a524" }}><span style={{ fontSize: 40 }}>⏳</span></div><h2>¡Ya casi!</h2><p style={{ color: "#6b7a72", margin: 0 }}>Te guardamos la cancha. Falta la seña para confirmarla.</p></>
            : <><div className="rv-check"><svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg></div>
              <h2>{hecha.vista ? "Tu reserva" : "¡Reserva confirmada!"}</h2><p style={{ color: "#6b7a72", margin: 0 }}>{hecha.vista ? "Te esperamos " + emoji : "¡Nos vemos en la cancha, " + String(hecha.nombre || "").split(" ")[0] + "! " + emoji}</p></>}
          <div className="rv-ticket">
            <div className="rv-fila"><span>Día</span><b>{(d => d.charAt(0).toUpperCase() + d.slice(1))(diaLargo(hecha.inicio))}</b></div>
            <div className="rv-fila"><span>Horario</span><b>{hecha.inicio.slice(11, 16)} a {hecha.fin.slice(11, 16)} h</b></div>
            <div className="rv-fila"><span>Cancha</span><b>{hecha.cancha}</b></div>
            {hecha.precio > 0 && <div className="rv-fila"><span>Precio</span><b>{plata(hecha.precio)}</b></div>}
            <div className="rv-fila"><span>Código</span><b className="rv-codigo">{hecha.codigo}</b></div>
          </div>
          {hecha.estado !== "cancelado" && hecha.sena_estado === "pendiente" && (() => { const falta = hecha.vence_en ? Math.max(0, Math.floor((new Date(hecha.vence_en).getTime() - ahora) / 1000)) : null; return (
            <div className="rv-sena"><b>💳 Seña: {plata(hecha.sena)}</b>{falta !== null && <> · te quedan<span className="rv-reloj">{Math.floor(falta / 60)}:{String(falta % 60).padStart(2, "0")}</span></>}
              {hecha.link_pago ? <><br />Pagala con Mercado Pago y la reserva se confirma sola.<a className="rv-btn ancho" style={{ display: "block", textAlign: "center", textDecoration: "none", marginTop: 10 }} href={hecha.link_pago}>Pagar seña con Mercado Pago</a></>
                : hecha.transferencia ? <><br />Transferí a:<div className="rv-alias"><span>{hecha.transferencia}</span><button className="rv-copiar" onClick={() => { try { navigator.clipboard.writeText(hecha.transferencia.split("\n")[0].replace(/^alias:?\s*/i, "")); setCopiado(true); setTimeout(() => setCopiado(false), 1600); } catch (e) { /* nada */ } }}>{copiado ? "¡Copiado!" : "Copiar"}</button></div>
                  {c.whatsapp && <a className="rv-btn2 wa" style={{ marginTop: 10 }} href={waLink("¡Hola! Te mando el comprobante de la seña de mi reserva " + hecha.codigo + " (" + hecha.cancha + ", " + diaLargo(hecha.inicio) + " " + hecha.inicio.slice(11, 16) + " h) " + emoji)} target="_blank" rel="noopener">📎 Mandar comprobante</a>}</> : null}
            </div>); })()}
          {hecha.estado !== "cancelado" && hecha.sena_estado === "pagada" && <div className="rv-sena ok"><b>✅ Seña pagada: {plata(hecha.sena)}</b>{hecha.precio > hecha.sena ? <><br />El resto ({plata(hecha.precio - hecha.sena)}) lo pagás en el complejo.</> : null}</div>}
          {hecha.estado === "cancelado" && hecha.sena_estado === "vencida" && <div className="rv-sena">La seña no llegó a tiempo y la cancha se liberó. ¡Podés reservar de nuevo!</div>}
          {hecha.estado !== "cancelado" && hecha.sena_estado !== "pendiente" && <div className="rv-acc">
            <button className="rv-btn2" onClick={() => bajarCalendario(hecha, c.titulo, c.direccion)}>📅 Agendar</button>
            {c.whatsapp && <a className="rv-btn2 wa" href={waLink("¡Hola! Reservé la " + hecha.cancha + " el " + diaLargo(hecha.inicio) + " a las " + hecha.inicio.slice(11, 16) + " h. Código " + hecha.codigo + " " + emoji)} target="_blank" rel="noopener">💬 Avisar</a>}
          </div>}
          <button className="rv-btn ancho" style={{ marginTop: 10 }} onClick={() => setHecha(null)}>{hecha.vista ? "Cerrar" : "¡Listo!"}</button>
          {hecha.se_puede_cancelar && <button onClick={cancelar} style={{ marginTop: 12, background: "none", border: "none", color: "#b42318", fontWeight: 800, fontSize: 13.5 }}>Cancelar reserva</button>}
        </div></div>
      </>}
    </div>
  );
}
