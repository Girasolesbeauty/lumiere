// Sonidos ASMR del Calendario de Adviento: clics, pops, burbujitas, papel de regalo, cinta que se desliza y brillos suaves.
// Todos se sintetizan (sin archivos y sin música con derechos). Cada uno recibe (ctx, out, t, ...): el AudioContext,
// el nodo de salida (destination o la grabación del video) y el momento exacto en segundos del reloj del AudioContext.
const bufRuido = new WeakMap();
function ruido(ctx) {
  let b = bufRuido.get(ctx);
  if (!b) { b = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate); const d = b.getChannelData(0); for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1; bufRuido.set(ctx, b); }
  return b;
}
// Ráfaga de ruido filtrado muy corta (el "chasquido" de los clics y el crujido del papel)
function rafaga(ctx, out, t, dur, vol, f, q, tipo = "bandpass") {
  try {
    const s = ctx.createBufferSource(), fl = ctx.createBiquadFilter(), g = ctx.createGain();
    s.buffer = ruido(ctx); fl.type = tipo; fl.frequency.value = f; fl.Q.value = q;
    g.gain.setValueAtTime(.0001, t); g.gain.exponentialRampToValueAtTime(Math.max(.0002, vol), t + Math.min(.003, dur / 3)); g.gain.exponentialRampToValueAtTime(.0001, t + dur);
    s.connect(fl); fl.connect(g); g.connect(out); s.start(t, Math.random() * 1.6, dur + .02);
  } catch (e) {}
}
function tono(ctx, out, t, f1, f2, dur, vol, tipo = "sine") {
  try {
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.type = tipo; o.frequency.setValueAtTime(f1, t); if (f2) o.frequency.exponentialRampToValueAtTime(f2, t + dur * .8);
    g.gain.setValueAtTime(.0001, t); g.gain.exponentialRampToValueAtTime(Math.max(.0002, vol), t + .004); g.gain.exponentialRampToValueAtTime(.0001, t + dur);
    o.connect(g); g.connect(out); o.start(t); o.stop(t + dur + .03);
  } catch (e) {}
}
// Barrido de aire suave (puertas, tarjetas que se deslizan)
function barrido(ctx, out, t, dur, vol, f1, f2) {
  try {
    const s = ctx.createBufferSource(), fl = ctx.createBiquadFilter(), g = ctx.createGain();
    s.buffer = ruido(ctx); fl.type = "bandpass"; fl.Q.value = .9; fl.frequency.setValueAtTime(f1, t); fl.frequency.exponentialRampToValueAtTime(f2, t + dur);
    g.gain.setValueAtTime(.0001, t); g.gain.exponentialRampToValueAtTime(Math.max(.0002, vol), t + dur * .4); g.gain.exponentialRampToValueAtTime(.0001, t + dur);
    s.connect(fl); fl.connect(g); g.connect(out); s.start(t, Math.random() * 1.2, dur + .05);
  } catch (e) {}
}
// "Clic" seco y satisfactorio (como un interruptor o el picaporte de la ventana)
export const sClic = (ctx, out, t, vol = .5, f = 3400) => { rafaga(ctx, out, t, .016, vol * .55, f, 3.2); tono(ctx, out, t, f / 2.6, f / 5, .022, vol * .35, "triangle"); };
// Pop de burbuja
export const sPop = (ctx, out, t, vol = .5) => { tono(ctx, out, t, 240, 760, .075, vol * .65); rafaga(ctx, out, t, .03, vol * .22, 1900, 1.2); };
// Burbujita que sube
export const sBurbuja = (ctx, out, t, vol = .4) => { tono(ctx, out, t, 420, 1500, .11, vol * .5); tono(ctx, out, t + .025, 900, 2500, .08, vol * .15); };
// Papel de regalo que cruje: muchos chasquiditos al azar
export const sPapel = (ctx, out, t, dur = .9, vol = .4) => {
  const n = Math.round(dur * 30);
  for (let i = 0; i < n; i++) { const k = i / n, v = vol * (.25 + .75 * Math.random()) * Math.sin(Math.PI * Math.min(1, k * 1.05)); rafaga(ctx, out, t + k * dur + Math.random() * .012, .005 + Math.random() * .016, v, 2600 + Math.random() * 5400, .8 + Math.random() * 2); }
};
// Cinta que se desliza
export const sCinta = (ctx, out, t, dur = .5, vol = .3) => barrido(ctx, out, t, dur, vol * .6, 1400, 7000);
// Aire suave (puertas que se abren, tarjeta que sube)
export const sSuave = (ctx, out, t, dur = .6, vol = .3) => barrido(ctx, out, t, dur, vol * .5, 500, 2200);
// Brillito mágico: pings agudos que se apagan
export const sBrillo = (ctx, out, t, vol = .3) => { for (let i = 0; i < 5; i++) tono(ctx, out, t + i * .055, 3400 + i * 620 + Math.random() * 180, 0, .28, vol * .22 * (1 - i * .13)); };
// Nota suave de cajita musical (para el toque mágico)
export const sNota = (ctx, out, t, f, vol = .04, dur = 1.2) => { tono(ctx, out, t, f, 0, dur, vol); tono(ctx, out, t, f * 3.01, 0, dur * .3, vol * .22); };
const ESC = [784, 988, 1175, 1568, 1976, 2349];

// ── Secuencias (t = momento de arranque; los tiempos relativos siguen la animación de la ventana de la tienda) ──
// La ventana se prende y se abre: clic, clic, clic de la luz, el sello que hace pop y las dos hojas que se abren
export function sAbrirVentana(ctx, out, t) {
  [.7, .82, .94].forEach((d, i) => sClic(ctx, out, t + d, .4 + i * .08, 3000 + i * 500));
  sPop(ctx, out, t + 1.15, .5); sBurbuja(ctx, out, t + 1.2, .3);
  sClic(ctx, out, t + 1.4, .55, 2400); sClic(ctx, out, t + 1.5, .5, 2800); sSuave(ctx, out, t + 1.45, .8, .35);
  sBrillo(ctx, out, t + 1.75, .35); sPop(ctx, out, t + 1.95, .3);
  ESC.slice(0, 5).forEach((f, i) => sNota(ctx, out, t + 1.55 + i * .11, f, .022, 1.3));
}
// El regalito: papel que cruje al sacudirse, la cinta que se suelta, el pop de la tapa y el brillo
export function sRegalo(ctx, out, t) {
  sPapel(ctx, out, t + .8, .75, .45); sCinta(ctx, out, t + 1.55, .5, .3);
  sClic(ctx, out, t + 1.35, .4, 2200); sClic(ctx, out, t + 1.45, .35, 2600);
  sPop(ctx, out, t + 2.3, .6); sBurbuja(ctx, out, t + 2.32, .35); sBrillo(ctx, out, t + 2.4, .4);
  ESC.slice(1).forEach((f, i) => sNota(ctx, out, t + 2.45 + i * .08, f, .02, 1.2));
}
export const sSelloDia = (ctx, out, t) => { sPop(ctx, out, t, .55); sBrillo(ctx, out, t + .1, .4); sBurbuja(ctx, out, t + .05, .3); };
export const sEstrella = (ctx, out, t) => { sBrillo(ctx, out, t, .45); sBrillo(ctx, out, t + .18, .3); sClic(ctx, out, t, .25, 4200); };
export const sCascabeles = (ctx, out, t) => { for (let i = 0; i < 10; i++) { tono(ctx, out, t + i * .12 + (i % 2) * .03, 3600 + (i % 3) * 420, 0, .22, .025 - i * .0015); rafaga(ctx, out, t + i * .12, .02, .05 - i * .003, 6500, 4); } };
export const sNevada = (ctx, out, t) => { sSuave(ctx, out, t, 1.1, .3); sBrillo(ctx, out, t + .2, .3); sBrillo(ctx, out, t + .55, .22); };
export const sHover = (ctx, out, t) => { sClic(ctx, out, t, .3, 3800); sBrillo(ctx, out, t + .03, .15); };
