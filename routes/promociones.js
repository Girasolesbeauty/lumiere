const express = require('express');
const router = express.Router();
const pool = require('../config/database');
const { porNegocio } = require('../lib/contexto');
// "También en la tienda online" (promos de tipo Descuento % y Cross-selling; ver lib/tienda.js promosTienda y crossTienda)
const enTiendaLista = porNegocio(false);
router.use(async (req, res, next) => {
  if (!enTiendaLista.get()) {
    try {
      await pool.query('ALTER TABLE promociones ADD COLUMN IF NOT EXISTS en_tienda BOOLEAN NOT NULL DEFAULT FALSE');
      // "Con cualquier medio menos este" (ej. el % OFF del Cyber no va con crédito: con crédito va la oferta en cuotas)
      await pool.query('ALTER TABLE promociones ADD COLUMN IF NOT EXISTS sin_medio_pago TEXT');
      // Solo en un local (null = en todos): ej. un producto que en Ushuaia no se mueve
      await pool.query('ALTER TABLE promociones ADD COLUMN IF NOT EXISTS local_id INT');
      // Combo: llevando todos estos productos (productos_ids, cada uno con su cantidad) tienen valor% sobre esos productos
      await pool.query('ALTER TABLE promociones ADD COLUMN IF NOT EXISTS combo_cantidades JSONB');
      enTiendaLista.set(true);
    } catch (e) {}
  }
  next();
});

// Rutina en cuotas: llevando N productos faciales distintos (sin los tipos excluidos, ej. mascarillas, y desde un precio)
// se puede pagar en X cuotas sin interés. En el local el Punto de Venta no deja usar ese medio si no se cumple; en la tienda
// es un aviso en el carrito. Con fechas (desde/hasta, hora argentina).
const FECHA_R = /^\d{4}-\d{2}-\d{2}$/;
function rutinaCuotasDe(v) {
  const k = v && typeof v === 'object' ? v : {};
  return {
    activo: !!k.activo,
    desde: FECHA_R.test(k.desde || '') ? k.desde : '', hasta: FECHA_R.test(k.hasta || '') ? k.hasta : '',
    minimo: Math.max(2, Math.min(10, parseInt(k.minimo) || 4)),
    cuotas: [3, 6, 9, 12].includes(parseInt(k.cuotas)) ? parseInt(k.cuotas) : 6,
    precio_min: Math.max(0, Math.round(parseFloat(k.precio_min) || 0)),
    excluir: [...new Set((Array.isArray(k.excluir) ? k.excluir : ['mascarilla']).map(x => String(x || '').slice(0, 30)).filter(Boolean))].slice(0, 20),
    medio_id: parseInt(k.medio_id) || null,
    online: !!k.online,
  };
}
const hoyAR = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });
const rutinaVigente = (r) => r.activo && (!r.desde || r.desde <= hoyAR()) && (!r.hasta || hoyAR() <= r.hasta);
async function leerRutinaCuotas(db = pool) {
  await db.query('ALTER TABLE configuracion_negocio ADD COLUMN IF NOT EXISTS promo_rutina JSONB');
  const r = rutinaCuotasDe(((await db.query('SELECT promo_rutina FROM configuracion_negocio LIMIT 1')).rows[0] || {}).promo_rutina);
  return { ...r, vigente: rutinaVigente(r) };
}
router.get('/rutina-cuotas', async (req, res) => {
  try { res.json(await leerRutinaCuotas()); } catch (e) { res.status(500).json({ error: 'No se pudo leer' }); }
});
router.put('/rutina-cuotas', async (req, res) => {
  try {
    const r = rutinaCuotasDe(req.body);
    if (r.activo && (!r.desde || !r.hasta || r.desde > r.hasta)) return res.status(400).json({ error: 'Revisá las fechas' });
    if (r.activo && !r.medio_id) return res.status(400).json({ error: 'Elegí con qué medio de pago se cobran las cuotas en el local' });
    await pool.query('ALTER TABLE configuracion_negocio ADD COLUMN IF NOT EXISTS promo_rutina JSONB');
    await pool.query('UPDATE configuracion_negocio SET promo_rutina = $1', [JSON.stringify(r)]);
    res.json({ ...r, vigente: rutinaVigente(r) });
  } catch (e) { res.status(500).json({ error: 'No se pudo guardar' }); }
});

// Plan de Cyber Monday (ofertas armadas, producto -> oferta, comisiones, fechas): uno solo por negocio, compartido
// por todas las que entran al sector (antes quedaba en el navegador de cada una)
async function asegurarPlan() {
  await pool.query('ALTER TABLE configuracion_negocio ADD COLUMN IF NOT EXISTS plan_liquidacion JSONB');
  await pool.query('ALTER TABLE configuracion_negocio ADD COLUMN IF NOT EXISTS plan_liquidacion_por TEXT');
  await pool.query('ALTER TABLE configuracion_negocio ADD COLUMN IF NOT EXISTS plan_liquidacion_en TIMESTAMP');
  await pool.query('ALTER TABLE configuracion_negocio ADD COLUMN IF NOT EXISTS plan_evento JSONB');
  await pool.query('ALTER TABLE promociones ADD COLUMN IF NOT EXISTS solo_tienda BOOLEAN NOT NULL DEFAULT FALSE');
}
// Modo Cyber de la tienda online (lo ven y editan quienes entran a Cyber Monday)
router.get('/cyber-tienda', async (req, res) => {
  try {
    // El Cyber Monday es solo del negocio original (Girasoles): los demás negocios no lo usan
    if (Number((req.negocio && req.negocio.id) || 1) !== 1) return res.status(403).json({ error: 'El Cyber Monday no está disponible en este negocio' });
    const tienda = require('../lib/tienda');
    const c = await tienda.leerConfig();
    const k = tienda.cyberDe(c);
    res.json({ cyber: k, en_curso: tienda.cyberVigente(k), slug: c.slug || null, publicada: !!c.activo, dominio: await tienda.dominioDe((req.negocio && req.negocio.id) || 1).catch(() => null) });
  } catch (e) { console.error('[cyber tienda]', e.message); res.status(500).json({ error: 'No se pudo leer' }); }
});
router.put('/cyber-tienda', async (req, res) => {
  try {
    // El Cyber Monday es solo del negocio original (Girasoles): los demás negocios no lo usan
    if (Number((req.negocio && req.negocio.id) || 1) !== 1) return res.status(403).json({ error: 'El Cyber Monday no está disponible en este negocio' });
    const tienda = require('../lib/tienda');
    const c = await tienda.leerConfig();
    const ant = tienda.cyberDe(c), b = req.body || {};
    const k = tienda.cyberDe({ cyber: { ...b, token: ant.token || require('crypto').randomBytes(12).toString('hex') } });
    if (b.desde && b.hasta && k.desde > k.hasta) return res.status(400).json({ error: 'La fecha de fin tiene que ser después de la de inicio' });
    await pool.query('UPDATE tienda_config SET cyber = $1 WHERE id = 1', [JSON.stringify(k)]);
    res.json({ cyber: k, en_curso: tienda.cyberVigente(k) });
  } catch (e) { console.error('[cyber tienda]', e.message); res.status(500).json({ error: 'No se pudo guardar' }); }
});
// Calendario de Adviento de la tienda online
router.get('/adviento-tienda', async (req, res) => {
  try {
    const tienda = require('../lib/tienda');
    await tienda.asegurar();
    const c = await tienda.leerConfig();
    const a = tienda.advientoDe(c);
    // Álbum de sellos: cuántos tiene cada cliente (las que entran al sorteo, primero)
    const sellos = (await pool.query(`SELECT s.cliente_id, COUNT(*)::int AS sellos, MAX(c.nombre) AS nombre, MAX(c.telefono) AS telefono
      FROM tienda_adv_sellos s LEFT JOIN clientes c ON c.id = s.cliente_id WHERE s.anio = $1 GROUP BY s.cliente_id ORDER BY COUNT(*) DESC, MAX(s.creado_en) LIMIT 300`, [a.anio]).catch(() => ({ rows: [] }))).rows;
    res.json({ adviento: a, hoy: tienda.advientoHoy(a), slug: c.slug || null, publicada: !!c.activo, dominio: await tienda.dominioDe((req.negocio && req.negocio.id) || 1).catch(() => null), titulo_tienda: c.titulo || null, sellos, combos: tienda.ofertasDe(c).combos.map(x => ({ id: x.id, nombre: x.nombre, activo: x.activo })) });
  } catch (e) { console.error('[adviento]', e.message); res.status(500).json({ error: 'No se pudo leer' }); }
});
router.put('/adviento-tienda', async (req, res) => {
  try {
    const tienda = require('../lib/tienda');
    await tienda.asegurar();
    const c = await tienda.leerConfig();
    const ant = tienda.advientoDe(c);
    const a = tienda.advientoDe({ adviento: { ...(req.body || {}), token: ant.token || require('crypto').randomBytes(12).toString('hex') } });
    const falta = a.dias.find(d => tienda.advientoFalta(d));
    if (falta) return res.status(400).json({ error: 'Día ' + falta.dia + ': ' + tienda.advientoFalta(falta), dia: falta.dia });
    // Primero los cupones y descuentos (si un código ya existe no se guarda nada)
    const sync = await tienda.sincronizarAdviento(a);
    if (sync.error) return res.status(400).json({ error: sync.error });
    await pool.query('UPDATE tienda_config SET adviento = $1 WHERE id = 1', [JSON.stringify(a)]);
    res.json({ adviento: a, hoy: tienda.advientoHoy(a) });
  } catch (e) { console.error('[adviento]', e.message); res.status(500).json({ error: 'No se pudo guardar' }); }
});
// Sorteo del día del calendario: participan todas las compras de ese día (en los locales y online) desde el mínimo.
// Cada compra es una chance. Las ventas de la tienda web cuentan por el día del pedido (aunque se registren en la caja otro día).
const DIA_AR_S = (col) => `((${col} AT TIME ZONE current_setting('TimeZone')) AT TIME ZONE 'America/Argentina/Buenos_Aires')::date`;
const advSorteoCols = porNegocio(false);
async function advSorteoTabla() {
  await pool.query(`CREATE TABLE IF NOT EXISTS adviento_sorteos (anio INT NOT NULL, dia INT NOT NULL, premio TEXT, minimo NUMERIC,
    participantes INT, ganador JSONB, sorteado_en TIMESTAMPTZ DEFAULT NOW(), sorteado_por TEXT, PRIMARY KEY (anio, dia))`);
  // La ganadora recién se ve en la tienda cuando la dueña la confirma (confirmado_en)
  if (!advSorteoCols.get()) {
    await pool.query('ALTER TABLE adviento_sorteos ADD COLUMN IF NOT EXISTS confirmado_en TIMESTAMPTZ');
    await pool.query('ALTER TABLE adviento_sorteos ADD COLUMN IF NOT EXISTS confirmado_por TEXT');
    advSorteoCols.set(true);
  }
}
async function advSorteoDatos(req) {
  const tienda = require('../lib/tienda');
  await tienda.asegurar();
  const a = tienda.advientoDe(await tienda.leerConfig()), dia = parseInt(req.params.dia);
  const d = a.dias[dia - 1];
  if (!d || d.tipo !== 'sorteo') return { error: 'Ese día no es un sorteo' };
  const fecha = a.anio + '-12-' + String(dia).padStart(2, '0'), minimo = Number(d.minimo) || 0;
  const { hayTienda } = require('../lib/tiendaWeb');
  const web = await hayTienda().catch(() => false);
  const ventas = (await pool.query(`
    SELECT 'venta' AS tipo, v.id, v.cliente_id, v.numero_factura AS comprobante, v.total::numeric AS total, v.local_id, c.nombre, c.telefono,
      to_char((v.creado_en AT TIME ZONE current_setting('TimeZone')) AT TIME ZONE 'America/Argentina/Buenos_Aires', 'HH24:MI') AS hora
    FROM ventas v LEFT JOIN clientes c ON c.id = v.cliente_id
    WHERE ${DIA_AR_S('v.creado_en')} = $1::date AND COALESCE(v.anulada, FALSE) = FALSE AND COALESCE(v.canal, '') <> 'prueba'
      AND v.total >= $2 ${web ? 'AND NOT EXISTS (SELECT 1 FROM tienda_pedidos tp WHERE tp.venta_id = v.id)' : ''}
    ORDER BY v.creado_en`, [fecha, minimo])).rows;
  const pedidos = web ? (await pool.query(`
    SELECT 'web' AS tipo, tp.id, tp.cliente_id, COALESCE(to_jsonb(tp.*) ->> 'numero', tp.codigo) AS comprobante, tp.total::numeric AS total, tp.local_id,
      COALESCE(c.nombre, tp.nombre) AS nombre, COALESCE(c.telefono, to_jsonb(tp.*) ->> 'telefono') AS telefono,
      to_char((tp.creado_en AT TIME ZONE current_setting('TimeZone')) AT TIME ZONE 'America/Argentina/Buenos_Aires', 'HH24:MI') AS hora
    FROM tienda_pedidos tp LEFT JOIN clientes c ON c.id = tp.cliente_id
    WHERE ${DIA_AR_S('tp.creado_en')} = $1::date AND tp.estado <> 'cancelado' AND COALESCE(tp.tipo, '') NOT IN ('giftcard', 'rifa')
      AND (tp.pagado_en IS NOT NULL OR tp.venta_id IS NOT NULL) AND tp.total >= $2
    ORDER BY tp.creado_en`, [fecha, minimo]).catch(() => ({ rows: [] }))).rows : [];
  const participantes = [...ventas, ...pedidos].map(x => ({ ...x, total: Number(x.total) || 0, nombre: x.nombre || 'Sin cliente cargado' }));
  await advSorteoTabla();
  const g = (await pool.query('SELECT * FROM adviento_sorteos WHERE anio = $1 AND dia = $2', [a.anio, dia])).rows[0] || null;
  return { a, d, dia, fecha, minimo, participantes, sorteo: g, hoy: tienda.advientoHoy(a) };
}
router.get('/adviento-tienda/sorteo/:dia', async (req, res) => {
  try {
    const r = await advSorteoDatos(req);
    if (r.error) return res.status(400).json({ error: r.error });
    res.json({ dia: r.dia, fecha: r.fecha, premio: r.d.regalo, minimo: r.minimo, participantes: r.participantes, sorteo: r.sorteo });
  } catch (e) { console.error('[adviento sorteo]', e.message); res.status(500).json({ error: 'No se pudo leer el sorteo' }); }
});
router.post('/adviento-tienda/sorteo/:dia', async (req, res) => {
  try {
    const r = await advSorteoDatos(req);
    if (r.error) return res.status(400).json({ error: r.error });
    if (r.sorteo && r.sorteo.ganador && !(req.body && req.body.de_nuevo)) return res.status(400).json({ error: 'Ese día ya se sorteó' });
    // Recién cuando terminó el día (que entren todas las compras); "ahora" solo si lo pide a propósito
    const hoyAR = new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);
    if (r.fecha > hoyAR) return res.status(400).json({ error: 'Todavía no llegó ese día' });
    if (r.fecha === hoyAR && !(req.body && req.body.antes)) return res.status(400).json({ error: 'El día todavía no terminó: pueden entrar más compras', antes: true });
    if (!r.participantes.length) return res.status(400).json({ error: 'No hay compras que participen' + (r.minimo ? ' (desde $' + r.minimo.toLocaleString('es-AR') + ')' : '') });
    const g = r.participantes[require('crypto').randomInt(r.participantes.length)];
    const u = req.usuario || {};
    await pool.query(`INSERT INTO adviento_sorteos (anio, dia, premio, minimo, participantes, ganador, sorteado_en, sorteado_por)
      VALUES ($1, $2, $3, $4, $5, $6, NOW(), $7)
      ON CONFLICT (anio, dia) DO UPDATE SET premio = EXCLUDED.premio, minimo = EXCLUDED.minimo, participantes = EXCLUDED.participantes,
        ganador = EXCLUDED.ganador, sorteado_en = NOW(), sorteado_por = EXCLUDED.sorteado_por, confirmado_en = NULL, confirmado_por = NULL`,
      [r.a.anio, r.dia, r.d.regalo, r.minimo, r.participantes.length, JSON.stringify(g), u.nombre || null]);
    res.json({ ganador: g, participantes: r.participantes.length });
  } catch (e) { console.error('[adviento sorteo]', e.message); res.status(500).json({ error: 'No se pudo sortear' }); }
});
// Confirmar (o retirar la confirmación de) la ganadora: hasta que no se confirma, ninguna clienta ve nada del resultado
router.post('/adviento-tienda/sorteo/:dia/confirmar', async (req, res) => {
  try {
    const r = await advSorteoDatos(req);
    if (r.error) return res.status(400).json({ error: r.error });
    if (!r.sorteo || !r.sorteo.ganador) return res.status(400).json({ error: 'Primero hay que sortear' });
    const si = !(req.body && req.body.confirmar === false), u = req.usuario || {};
    await pool.query('UPDATE adviento_sorteos SET confirmado_en = ' + (si ? 'NOW()' : 'NULL') + ', confirmado_por = $3 WHERE anio = $1 AND dia = $2', [r.a.anio, r.dia, si ? (u.nombre || null) : null]);
    res.json({ ok: true, confirmado: si });
  } catch (e) { console.error('[adviento sorteo]', e.message); res.status(500).json({ error: 'No se pudo confirmar' }); }
});
// Halloween en la tienda online (diseño, juego "¿Dulce o truco?" y sector de productos)
router.get('/halloween-tienda', async (req, res) => {
  try {
    const tienda = require('../lib/tienda');
    await tienda.asegurar();
    const c = await tienda.leerConfig();
    const h = tienda.halloweenDe(c);
    const jugadas = (await pool.query(`SELECT texto, tipo, COUNT(*)::int AS n FROM tienda_halloween WHERE temporada = $1 GROUP BY texto, tipo ORDER BY n DESC`, ['hw-' + h.desde.slice(0, 10)]).catch(() => ({ rows: [] }))).rows;
    const usados = (await pool.query(`SELECT COUNT(*)::int AS n FROM tienda_halloween th JOIN cupones cu ON cu.codigo = th.cupon WHERE th.temporada = $1 AND COALESCE(cu.usos, 0) > 0`, ['hw-' + h.desde.slice(0, 10)]).catch(() => ({ rows: [{ n: 0 }] }))).rows[0].n;
    // Quiénes abrieron calabazas: cada cliente con sus premios (y si ya usó cada código)
    const quienes = (await pool.query(`SELECT th.cliente_id, cl.nombre, cl.telefono, MAX(th.creado_en) AS ultima,
        json_agg(json_build_object('texto', th.texto, 'tipo', th.tipo, 'cupon', th.cupon, 'regalo', th.regalo, 'usado', COALESCE(cu.usos, 0) > 0 OR th.pedido_id IS NOT NULL) ORDER BY th.id) AS premios
      FROM tienda_halloween th LEFT JOIN clientes cl ON cl.id = th.cliente_id LEFT JOIN cupones cu ON cu.codigo = th.cupon
      WHERE th.temporada = $1 GROUP BY th.cliente_id, cl.nombre, cl.telefono ORDER BY MAX(th.creado_en) DESC LIMIT 500`, ['hw-' + h.desde.slice(0, 10)]).catch(() => ({ rows: [] }))).rows;
    res.json({ halloween: h, en_curso: tienda.halloweenVigente(h), slug: c.slug || null, publicada: !!c.activo, dominio: await tienda.dominioDe((req.negocio && req.negocio.id) || 1).catch(() => null), jugadas, cupones_usados: usados, quienes });
  } catch (e) { console.error('[halloween tienda]', e.message); res.status(500).json({ error: 'No se pudo leer' }); }
});
router.put('/halloween-tienda', async (req, res) => {
  try {
    const tienda = require('../lib/tienda');
    await tienda.asegurar();
    const c = await tienda.leerConfig();
    const ant = tienda.halloweenDe(c), b = req.body || {};
    const h = tienda.halloweenDe({ halloween: { ...b, token: ant.token || require('crypto').randomBytes(12).toString('hex') } });
    if (h.desde > h.hasta) return res.status(400).json({ error: 'La fecha de fin tiene que ser después de la de inicio' });
    if (h.juego && !h.premios.some(x => x.chance > 0)) return res.status(400).json({ error: 'Poné chances a los premios del juego' });
    await pool.query('UPDATE tienda_config SET halloween = $1 WHERE id = 1', [JSON.stringify(h)]);
    res.json({ halloween: h, en_curso: tienda.halloweenVigente(h) });
  } catch (e) { console.error('[halloween tienda]', e.message); res.status(500).json({ error: 'No se pudo guardar' }); }
});
// ===== Resultado de una liquidación (ej. Cyber Monday) =====
// Los eventos se reconocen por el nombre de sus promos: "<evento> · <oferta>" (así las crea el plan de liquidación).
const AR_FECHA = (col) => `((((${col}) AT TIME ZONE current_setting('TimeZone')) AT TIME ZONE 'America/Argentina/Buenos_Aires')::date)`;
router.get('/liquidacion/eventos', async (req, res) => {
  try {
    // Las del plan de liquidación ("Evento · oferta") y, si no, cualquier promo con fechas que diga Cyber
    const r = await pool.query(`SELECT CASE WHEN nombre LIKE '% · %' THEN split_part(nombre, ' · ', 1) ELSE nombre END AS nombre,
        MIN(fecha_inicio)::text AS desde, MAX(fecha_fin)::text AS hasta, COUNT(*)::int AS promos
      FROM promociones WHERE (nombre LIKE '% · %' OR nombre ILIKE '%cyber%' OR nombre ILIKE '%liquidac%') AND fecha_inicio IS NOT NULL
      GROUP BY 1 ORDER BY MAX(fecha_fin) DESC NULLS LAST, MIN(fecha_inicio) DESC LIMIT 20`);
    res.json(r.rows);
  } catch (e) { res.status(500).json({ error: 'No se pudieron cargar los eventos' }); }
});
// Extender (o acortar) un evento ya creado: cambia la fecha de fin de todas sus ofertas, de sus combos en la tienda y,
// si es el Cyber de la tienda, también su cuenta regresiva. No hace falta volver a crear las ofertas.
router.put('/liquidacion/extender', async (req, res) => {
  const b = req.body || {};
  const nombre = String(b.nombre || '').trim().slice(0, 80);
  const hasta = String(b.hasta || '');
  if (!nombre) return res.status(400).json({ error: 'Falta el evento' });
  // Los días del Calendario de Adviento valen cada uno su día: alargarlos todos juntos prendería otra vez los días pasados
  if (nombre.toLowerCase() === 'calendario de adviento') return res.status(400).json({ error: 'Las ofertas del Calendario de Adviento se cambian desde Calendario de Adviento' });
  if (!FECHA.test(hasta)) return res.status(400).json({ error: 'Revisá la fecha' });
  const hoy = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });
  if (hasta < hoy) return res.status(400).json({ error: 'La nueva fecha de fin no puede ser anterior a hoy' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const like = nombre.replace(/[%_\\]/g, '\\$&') + ' · %';
    const r = await client.query(`UPDATE promociones SET fecha_fin = $2::date, activo = TRUE WHERE (nombre LIKE $1 OR nombre = $3) AND fecha_inicio IS NOT NULL AND fecha_inicio <= $2::date RETURNING id`, [like, hasta, nombre]);
    if (!r.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'No encontré ofertas de "' + nombre + '"' }); }
    let combos = 0, cyber = false;
    const tiendaLib = require('../lib/tienda');
    const c = (await client.query('SELECT ofertas, cyber FROM tienda_config WHERE id = 1').catch(() => ({ rows: [] }))).rows[0];
    if (c) {
      // Combos del evento en la tienda (se crearon con el prefijo del evento)
      const pref = 'cy' + nombre.toLowerCase().normalize('NFD').replace(/[^a-z0-9]/g, '').slice(0, 6);
      const o = c.ofertas || {};
      if (Array.isArray(o.combos)) {
        const nuevos = o.combos.map(x => (String(x.id || '').startsWith(pref) && x.desde ? (combos++, { ...x, hasta }) : x));
        if (combos) await client.query('UPDATE tienda_config SET ofertas = $1 WHERE id = 1', [JSON.stringify({ ...o, combos: nuevos })]);
      }
      // El modo Cyber de la tienda (cuenta regresiva arriba): si es un Cyber, se alarga hasta las 23:59 de ese día
      if (c.cyber && (/cyber/i.test(nombre) || String(tiendaLib.cyberDe(c).nombre).toLowerCase() === String(nombre).toLowerCase())) {
        const k = tiendaLib.cyberDe(c);
        if (k.hasta.slice(0, 10) !== hasta) { await client.query('UPDATE tienda_config SET cyber = $1 WHERE id = 1', [JSON.stringify({ ...k, hasta: hasta + 'T23:59' })]); cyber = true; }
      }
    }
    await client.query('COMMIT');
    res.json({ ok: true, ofertas: r.rows.length, combos, cyber, hasta });
  } catch (e) { await client.query('ROLLBACK').catch(() => {}); console.error('[extender]', e.message); res.status(500).json({ error: 'No se pudo extender: ' + e.message }); }
  finally { client.release(); }
});
// Terminar un evento (Cyber, liquidación...) de una vez: apaga sus ofertas (local y tienda), sus combos de la tienda,
// el modo Cyber de la tienda y, si se eligen, las formas de pago en cuotas sin interés que se habían habilitado para
// el evento y la promo "Rutina en cuotas". No borra nada: el resultado del evento se sigue viendo igual.
router.put('/liquidacion/terminar', async (req, res) => {
  const b = req.body || {};
  const nombre = String(b.nombre || '').trim().slice(0, 80);
  if (!nombre) return res.status(400).json({ error: 'Falta el evento' });
  const medios = [...new Set((Array.isArray(b.medios_ids) ? b.medios_ids : []).map(Number).filter(n => Number.isInteger(n) && n > 0))];
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const like = nombre.replace(/[%_\\]/g, '\\$&') + ' · %';
    // En un Cyber también se apagan las promos sueltas que digan "cyber" (las creadas a mano, sin el formato "Evento · oferta")
    const normEv = (x) => String(x || '').toLowerCase().normalize('NFD').replace(/[^a-z0-9]/g, '');
    const esCyber = /cyber/i.test(nombre);
    const r = await client.query(`UPDATE promociones SET activo = FALSE WHERE (nombre LIKE $1 OR nombre = $2${esCyber ? " OR nombre ILIKE '%cyber%'" : ''}) AND activo = TRUE RETURNING id`, [like, nombre]);
    let combos = 0, cyber = false, rutina = false, mediosOff = 0;
    const tiendaLib = require('../lib/tienda');
    // Sin tienda online la tabla no existe (y un error adentro de la transacción la cancelaría entera)
    const hayTienda = (await client.query("SELECT to_regclass('tienda_config') IS NOT NULL AS hay")).rows[0].hay;
    const c = hayTienda ? (await client.query('SELECT ofertas, cyber FROM tienda_config WHERE id = 1')).rows[0] : null;
    if (c) {
      const pref = 'cy' + nombre.toLowerCase().normalize('NFD').replace(/[^a-z0-9]/g, '').slice(0, 6);
      const o = c.ofertas || {};
      if (Array.isArray(o.combos)) {
        const nuevos = o.combos.map(x => (String(x.id || '').startsWith(pref) && x.activo !== false ? (combos++, { ...x, activo: false }) : x));
        if (combos) await client.query('UPDATE tienda_config SET ofertas = $1 WHERE id = 1', [JSON.stringify({ ...o, combos: nuevos })]);
      }
      // El diseño especial de la tienda se apaga si es el de este evento (Cyber Monday, Black Friday…)
      const kc = c.cyber ? tiendaLib.cyberDe(c) : null;
      if (kc && kc.activo && (/cyber/i.test(nombre) || normEv(kc.nombre) === normEv(nombre))) {
        await client.query('UPDATE tienda_config SET cyber = $1 WHERE id = 1', [JSON.stringify({ ...c.cyber, activo: false })]);
        cyber = true;
      }
    }
    if (medios.length) {
      const m = await client.query('UPDATE medios_pago SET activo = FALSE WHERE id = ANY($1::int[]) AND activo = TRUE RETURNING id', [medios]);
      mediosOff = m.rows.length;
    }
    if (b.rutina === true) {
      await client.query('ALTER TABLE configuracion_negocio ADD COLUMN IF NOT EXISTS promo_rutina JSONB');
      const rr = await client.query(`UPDATE configuracion_negocio SET promo_rutina = jsonb_set(promo_rutina, '{activo}', 'false'::jsonb)
        WHERE promo_rutina IS NOT NULL AND COALESCE((promo_rutina->>'activo')::boolean, FALSE) = TRUE RETURNING 1`);
      rutina = rr.rows.length > 0;
    }
    await client.query('COMMIT');
    res.json({ ok: true, ofertas: r.rows.length, combos, cyber, medios: mediosOff, rutina });
  } catch (e) { await client.query('ROLLBACK').catch(() => {}); console.error('[terminar]', e.message); res.status(500).json({ error: 'No se pudo terminar: ' + e.message }); }
  finally { client.release(); }
});
// Qué se vendió de los productos del evento, separados por cómo estaban según la rotación el día que empezó
// (mismo criterio que Análisis de inventario › Rotación, con los 90 días anteriores al evento).
router.get('/liquidacion/resultado', async (req, res) => {
  try {
    const nombre = String(req.query.nombre || '').trim().slice(0, 80);
    if (!nombre) return res.status(400).json({ error: 'Falta el evento' });
    const pr = (await pool.query(`SELECT productos_ids, fecha_inicio::text AS desde, COALESCE(fecha_fin, CURRENT_DATE)::text AS hasta FROM promociones WHERE nombre LIKE $1 OR nombre = $2`,
      [nombre.replace(/[%_\\]/g, '\\$&') + ' · %', nombre])).rows.filter(x => x.desde);
    if (!pr.length) return res.status(404).json({ error: 'No encontré ofertas de "' + nombre + '"' });
    const ids = [...new Set(pr.flatMap(x => (x.productos_ids || []).map(Number)).filter(n => n > 0))];
    const desde = pr.map(x => x.desde).filter(Boolean).sort()[0];
    const hasta = pr.map(x => x.hasta).filter(Boolean).sort().slice(-1)[0];
    const { IMPORTE_VI } = require('../lib/importeReal');
    const VALIDA = `COALESCE(v.anulada, FALSE) = FALSE AND COALESCE(v.canal, '') <> 'prueba' AND (COALESCE(v.es_preventa, FALSE) = FALSE OR v.estado_pago = 'confirmada')`;
    let diasEval = 45;
    try { const c = (await pool.query('SELECT rotacion_dias_evaluacion FROM configuracion_negocio WHERE id = 1')).rows[0]; const v = c && parseInt(c.rotacion_dias_evaluacion); if (v >= 0) diasEval = v; } catch (e) {}
    const hayIngresos = !!(await pool.query(`SELECT to_regclass('ordenes_ingreso_items') AS t`)).rows[0].t;
    const r = await pool.query(`
      SELECT p.id, p.nombre, p.marca, COALESCE(p.costo, 0) AS costo, COALESCE(p.precio, 0) AS precio,
        COALESCE(p.stock_rg, 0) + COALESCE(p.stock_ush, 0) AS stock_hoy,
        COALESCE(ev.unidades, 0) AS vendidas, COALESCE(ev.cobrado, 0) AS cobrado,
        COALESCE(desp.unidades, 0) AS vendidas_desde, COALESCE(ant.unidades, 0) AS antes90,
        ${hayIngresos ? 'COALESCE(ing.unidades, 0)' : '0'} AS ingresaron, ${hayIngresos ? 'ing0.primero' : 'NULL::timestamp'} AS llego_en
      FROM productos p
      LEFT JOIN (SELECT vi.producto_id, SUM(vi.cantidad) AS unidades, SUM(${IMPORTE_VI}) AS cobrado FROM venta_items vi JOIN ventas v ON v.id = vi.venta_id
        WHERE ${VALIDA} AND ${AR_FECHA('v.creado_en')} BETWEEN $2::date AND $3::date GROUP BY 1) ev ON ev.producto_id = p.id
      LEFT JOIN (SELECT vi.producto_id, SUM(vi.cantidad) AS unidades FROM venta_items vi JOIN ventas v ON v.id = vi.venta_id
        WHERE ${VALIDA} AND ${AR_FECHA('v.creado_en')} >= $2::date GROUP BY 1) desp ON desp.producto_id = p.id
      LEFT JOIN (SELECT vi.producto_id, SUM(vi.cantidad) AS unidades FROM venta_items vi JOIN ventas v ON v.id = vi.venta_id
        WHERE ${VALIDA} AND ${AR_FECHA('v.creado_en')} >= $2::date - 90 AND ${AR_FECHA('v.creado_en')} < $2::date GROUP BY 1) ant ON ant.producto_id = p.id
      ${hayIngresos ? `LEFT JOIN (SELECT producto_id, SUM(CASE WHEN fecha_recepcion_rg::date >= $2::date THEN COALESCE(recibido_rg, 0) ELSE 0 END
          + CASE WHEN fecha_recepcion_ush::date >= $2::date THEN COALESCE(recibido_ush, 0) ELSE 0 END) AS unidades FROM ordenes_ingreso_items GROUP BY 1) ing ON ing.producto_id = p.id
        LEFT JOIN (SELECT oii.producto_id, MIN(oi.creado_en) AS primero FROM ordenes_ingreso_items oii JOIN ordenes_ingreso oi ON oi.id = oii.orden_id GROUP BY 1) ing0 ON ing0.producto_id = p.id` : ''}
      WHERE p.id = ANY($1)`, [ids, desde, hasta]);
    const inicio = new Date(desde + 'T12:00:00-03:00').getTime();
    const productos = r.rows.map(x => {
      const n = (k) => parseFloat(x[k]) || 0;
      // Stock el día que empezó (aprox.): el de hoy + lo vendido desde entonces - lo que entró desde entonces
      const stockInicio = Math.max(0, n('stock_hoy') + n('vendidas_desde') - n('ingresaron'));
      const edad = x.llego_en ? Math.floor((inicio - new Date(x.llego_en).getTime()) / 864e5) : null;
      const diasVenta = edad !== null && edad < 90 ? Math.max(7, edad) : 90;
      const ritmo = n('antes90') / diasVenta, diasStock = ritmo > 0 ? stockInicio / ritmo : null;
      const estado = stockInicio <= 0 ? 'sin_stock' : diasStock !== null && diasStock <= 30 ? 'rapido' : edad !== null && edad < diasEval ? 'nuevo'
        : n('antes90') <= 0 ? 'parado' : diasStock <= 90 ? 'normal' : 'lento';
      return { id: x.id, nombre: x.nombre, marca: x.marca, estado, stock_inicio: stockInicio, stock_hoy: n('stock_hoy'), vendidas: n('vendidas'),
        cobrado: Math.round(n('cobrado')), costo: n('costo'), precio: n('precio'), antes90: n('antes90'),
        recuperado_costo: Math.round(n('vendidas') * n('costo')), pct: stockInicio > 0 ? Math.round(Math.min(1, n('vendidas') / stockInicio) * 100) : null };
    }).sort((a, b) => b.vendidas - a.vendidas || b.stock_inicio - a.stock_inicio);
    const grupos = {};
    productos.forEach(x => {
      const g = grupos[x.estado] = grupos[x.estado] || { productos: 0, vendieron: 0, stock_inicio: 0, vendidas: 0, cobrado: 0, recuperado_costo: 0, capital_inicio: 0, quedan: 0, capital_queda: 0 };
      g.productos++; if (x.vendidas > 0) g.vendieron++;
      g.stock_inicio += x.stock_inicio; g.vendidas += x.vendidas; g.cobrado += x.cobrado; g.recuperado_costo += x.recuperado_costo;
      g.capital_inicio += x.stock_inicio * x.costo; g.quedan += x.stock_hoy; g.capital_queda += x.stock_hoy * x.costo;
    });
    const tot = (await pool.query(`SELECT COALESCE(SUM(v.total), 0) AS total, COUNT(*)::int AS ventas FROM ventas v WHERE ${VALIDA} AND ${AR_FECHA('v.creado_en')} BETWEEN $1::date AND $2::date`, [desde, hasta])).rows[0];
    res.json({ nombre, desde, hasta, productos, grupos, ventas_evento: { total: Math.round(parseFloat(tot.total) || 0), cantidad: tot.ventas } });
  } catch (e) { console.error('[liquidacion resultado]', e.message); res.status(500).json({ error: 'No se pudo armar el resultado: ' + e.message }); }
});

router.get('/plan-liquidacion', async (req, res) => {
  try {
    await asegurarPlan();
    const r = (await pool.query('SELECT plan_liquidacion, plan_liquidacion_por, plan_liquidacion_en FROM configuracion_negocio LIMIT 1')).rows[0] || {};
    res.json({ plan: r.plan_liquidacion || null, por: r.plan_liquidacion_por || null, en: r.plan_liquidacion_en || null });
  } catch (e) { res.status(500).json({ error: 'No se pudo leer el plan' }); }
});
router.put('/plan-liquidacion', async (req, res) => {
  try {
    const plan = (req.body || {}).plan;
    if (!plan || typeof plan !== 'object' || Array.isArray(plan)) return res.status(400).json({ error: 'Plan inválido' });
    const txt = JSON.stringify(plan);
    if (txt.length > 800000) return res.status(400).json({ error: 'El plan es demasiado grande' });
    await asegurarPlan();
    const u = req.usuario || {};
    const por = u.nombre || (u.id ? ((await pool.query('SELECT nombre FROM usuarios WHERE id = $1', [u.id]).catch(() => ({ rows: [] }))).rows[0] || {}).nombre : null) || null;
    const r = (await pool.query('UPDATE configuracion_negocio SET plan_liquidacion = $1, plan_liquidacion_por = $2, plan_liquidacion_en = NOW() RETURNING plan_liquidacion_por, plan_liquidacion_en', [txt, por])).rows[0] || {};
    res.json({ ok: true, por: r.plan_liquidacion_por, en: r.plan_liquidacion_en });
  } catch (e) { res.status(500).json({ error: 'No se pudo guardar el plan' }); }
});

// Plan del evento (Black Friday): las ofertas armadas en "Black Friday" con sus productos tildados, para volver a editarlas
router.get('/plan-evento', async (req, res) => {
  try {
    await asegurarPlan();
    const r = (await pool.query('SELECT plan_evento FROM configuracion_negocio LIMIT 1')).rows[0] || {};
    res.json({ plan: r.plan_evento || null });
  } catch (e) { res.status(500).json({ error: 'No se pudo leer el plan' }); }
});
router.put('/plan-evento', async (req, res) => {
  try {
    const plan = (req.body || {}).plan;
    if (!plan || typeof plan !== 'object' || Array.isArray(plan)) return res.status(400).json({ error: 'Plan inválido' });
    const txt = JSON.stringify(plan);
    if (txt.length > 400000) return res.status(400).json({ error: 'El plan es demasiado grande' });
    await asegurarPlan();
    await pool.query('UPDATE configuracion_negocio SET plan_evento = $1', [txt]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: 'No se pudo guardar el plan' }); }
});

// Listar promociones. ?activas=true&vigentes=true para el POS
router.get('/', async (req, res) => {
  try {
    const { activas, vigentes } = req.query;
    if (req.query.con_dia === '1') await asegurarPlan().catch(() => {});
    await require('../lib/tienda').repararAdviento();
    let q = 'SELECT * FROM promociones WHERE 1=1';
    // Punto de Venta y Buscar precio: sin las ofertas que son solo de la tienda online (ej. Black Friday con Mercado Pago)
    if (req.query.con_dia === '1') q += ' AND solo_tienda IS NOT TRUE';
    if (activas === 'true') q += ' AND activo = TRUE';
    if (vigentes === 'true') q += " AND (fecha_inicio IS NULL OR fecha_inicio <= (NOW() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date) AND (fecha_fin IS NULL OR fecha_fin >= (NOW() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date)";
    q += ' ORDER BY creado_en DESC';
    const r = await pool.query(q);
    // con_dia=1 (Punto de Venta y Buscar precio): la oferta del día de la tienda también vale en el local, como una promo más
    const extra = req.query.con_dia === '1' ? await promosOfertaDia().catch(() => []) : [];
    res.json([...extra, ...r.rows]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// La oferta del día (Tienda online › Ofertas y combos) como promo del local: un % sobre ese producto (el que da su precio de
// oferta), sin combinarse con otras, solo hasta su hora de fin y con las formas de pago elegidas: transferencia → transferencia;
// paga al retirar → efectivo o débito. Mercado Pago y GoCuotas son solo de la tienda.
async function promosOfertaDia() {
  const tienda = require('../lib/tienda');
  const c = (await pool.query('SELECT ofertas FROM tienda_config WHERE id = 1').catch(() => ({ rows: [] }))).rows[0];
  const d = c && tienda.ofertaDiaActiva(c);
  if (!d) return [];
  const p = (await pool.query('SELECT precio FROM productos WHERE id = $1', [d.producto_id])).rows[0];
  const lista = p ? parseFloat(p.precio) || 0 : 0;
  if (!(lista > d.precio)) return [];
  // Sin redondear: así el descuento da justo la diferencia de precio, sin centavos sueltos
  const pct = (1 - d.precio / lista) * 100;
  const pagos = d.pagos || [];
  const tipos = !pagos.length ? [null] : [...new Set(pagos.flatMap(k => k === 'transferencia' ? ['transferencia'] : k === 'retiro' ? ['efectivo', 'debito'] : []))];
  const hoy = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });
  const fin = new Date(d.hasta).toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });
  return tipos.map((t, k) => ({
    id: -1 - k, nombre: '⚡ ' + (d.titulo || 'Oferta del día') + (t ? ' (' + t + ')' : ''), tipo: 'descuento', valor: pct, aplica_a: 'productos',
    productos_ids: [d.producto_id], categorias: [], medio_pago_tipo: t, sin_medio_pago: null, combinable: false, activo: true,
    fecha_inicio: hoy, fecha_fin: fin, local_id: null, oferta_dia: true, hasta: d.hasta, precio_oferta: d.precio,
  }));
}

// Crear
router.post('/', async (req, res) => {
  try {
    const b = req.body;
    if (!b.nombre || !b.tipo) return res.status(400).json({ error: 'Nombre y tipo son obligatorios' });
    const r = await pool.query(
      `INSERT INTO promociones
        (nombre, tipo, valor, aplica_a, productos_ids, categorias, nx, ny, mismo_producto,
         producto_descuento_id, cross_producto_id, cross_producto_regalo_id, monto_minimo,
         medio_pago_tipo, combinable, fecha_inicio, fecha_fin, activo, en_tienda)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) RETURNING *`,
      [
        b.nombre, b.tipo, parseFloat(b.valor) || 0, b.aplica_a || 'todo',
        b.productos_ids || [], b.categorias || [],
        b.nx || null, b.ny || null, b.mismo_producto !== false,
        b.producto_descuento_id || null, b.cross_producto_id || null, b.cross_producto_regalo_id || null,
        b.monto_minimo || null, b.medio_pago_tipo || null,
        b.combinable === true, b.fecha_inicio || null, b.fecha_fin || null,
        b.activo !== false, b.en_tienda === true && (b.tipo === 'descuento' || b.tipo === 'cross')
      ]
    );
    res.status(201).json(r.rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Editar
router.put('/:id', async (req, res) => {
  try {
    const b = req.body;
    const r = await pool.query(
      `UPDATE promociones SET
        nombre=$1, tipo=$2, valor=$3, aplica_a=$4, productos_ids=$5, categorias=$6,
        nx=$7, ny=$8, mismo_producto=$9, producto_descuento_id=$10, cross_producto_id=$11,
        cross_producto_regalo_id=$12, monto_minimo=$13, medio_pago_tipo=$14, combinable=$15,
        fecha_inicio=$16, fecha_fin=$17, activo=$18, en_tienda=$20
       WHERE id=$19 RETURNING *`,
      [
        b.nombre, b.tipo, parseFloat(b.valor) || 0, b.aplica_a || 'todo',
        b.productos_ids || [], b.categorias || [],
        b.nx || null, b.ny || null, b.mismo_producto !== false,
        b.producto_descuento_id || null, b.cross_producto_id || null, b.cross_producto_regalo_id || null,
        b.monto_minimo || null, b.medio_pago_tipo || null,
        b.combinable === true, b.fecha_inicio || null, b.fecha_fin || null,
        b.activo !== false, req.params.id, b.en_tienda === true && (b.tipo === 'descuento' || b.tipo === 'cross')
      ]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Promocion no encontrada' });
    res.json(r.rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Activar/desactivar rapido
router.put('/:id/toggle', async (req, res) => {
  try {
    const r = await pool.query('UPDATE promociones SET activo = NOT activo WHERE id = $1 RETURNING *', [req.params.id]);
    if (!r.rows.length) return res.status(404).json({ error: 'No encontrada' });
    res.json(r.rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Eliminar
router.delete('/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM promociones WHERE id = $1', [req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Liquidación (Cyber Monday, Black Friday...): crea de una vez las promos que armó el plan de Lumiere.
// grupos: [{ pct, productos: [ids], pago: null | 'efectivo' | 'transferencia' }]. Las promos de un evento se llaman
// "<evento> · ..." y volver a crearlo reemplaza las anteriores. Opcional: sector en la tienda solo en esas fechas.
const FECHA = /^\d{4}-\d{2}-\d{2}$/;
router.post('/liquidacion', async (req, res) => {
  const b = req.body || {};
  const nombre = String(b.nombre || '').trim().slice(0, 40);
  if (nombre.length < 3) return res.status(400).json({ error: 'Ponele un nombre al evento' });
  if (!FECHA.test(b.desde || '') || !FECHA.test(b.hasta || '') || b.desde > b.hasta) return res.status(400).json({ error: 'Revisá las fechas' });
  const grupos = (Array.isArray(b.grupos) ? b.grupos : []).map(g => ({
    // 0% solo para "N cuotas sin interés" (la oferta son las cuotas)
    pct: Math.round(Math.min(80, Math.max(g.pago === 'credito' && parseInt(g.cuotas) > 1 ? 0 : 1, parseFloat(g.pct) || 0))),
    productos: [...new Set((Array.isArray(g.productos) ? g.productos : []).map(Number).filter(n => Number.isInteger(n) && n > 0))],
    pago: ['efectivo', 'transferencia', 'debito', 'credito', 'mercadopago'].includes(g.pago) ? g.pago : null,
    // Dónde vale: 'ambos' (tienda y locales), 'tienda' (solo la tienda online) o 'locales'
    canal: ['tienda', 'locales'].includes(g.canal) ? g.canal : g.pago === 'mercadopago' ? 'tienda' : 'ambos',
    sin: g.sin === 'credito' && !g.pago ? 'credito' : null,
    cuotas: Math.min(24, Math.max(0, parseInt(g.cuotas) || 0)),
    // Cómo se llama en la lista de promociones (ej. "Oferta 2: 30% OFF con transferencia")
    etiqueta: String(g.etiqueta || '').replace(/\s+/g, ' ').trim().slice(0, 90),
    local: parseInt(g.local) > 0 ? parseInt(g.local) : null,
    combo: g.tipo === 'combo',
    // 4x3 (lleva nx, paga ny): de los productos elegidos, combinados como quieran, el más barato gratis
    nxm: g.tipo === 'nxm' && parseInt(g.nx) > parseInt(g.ny) && parseInt(g.ny) > 0 ? { nx: Math.min(20, parseInt(g.nx)), ny: parseInt(g.ny) } : null,
    cantidades: g.tipo === 'combo' && g.cantidades && typeof g.cantidades === 'object'
      ? Object.fromEntries(Object.entries(g.cantidades).map(([k, v]) => [parseInt(k), Math.min(10, Math.max(1, parseInt(v) || 1))]).filter(([k, v]) => k > 0 && v > 1)) : null,
  })).filter(g => (g.pct || g.nxm || (g.pago === 'credito' && g.cuotas > 1)) && g.productos.length && (!g.combo || g.productos.reduce((s, id) => s + ((g.cantidades || {})[id] || 1), 0) >= 2)).slice(0, 200);
  if (!grupos.length) return res.status(400).json({ error: 'No hay productos con descuento' });
  const enTienda = b.en_tienda !== false;
  await asegurarPlan();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const viejas = await client.query(`DELETE FROM promociones WHERE nombre LIKE $1 RETURNING id`, [nombre.replace(/[%_\\]/g, '\\$&') + ' · %']);
    const PAGO_TXT = { efectivo: 'en efectivo', transferencia: 'con transferencia', debito: 'con débito', mercadopago: 'con débito o crédito en 1 cuota' };
    for (const g of grupos) {
      const txt = g.pago === 'credito' ? ' + ' + (g.cuotas || '') + ' cuotas sin interés (crédito)' : g.pago ? ' ' + PAGO_TXT[g.pago] : g.sin ? ' otros medios (menos crédito)' : ' otros medios';
      // La de crédito es solo del local: en la tienda las cuotas las da Mercado Pago
      // Los combos en la tienda online van como combos de la tienda (ver combos_tienda): la promo es para el local
      // Débito y crédito no existen en la tienda (ahí se paga con Mercado Pago); Mercado Pago es solo de la tienda
      if (g.nxm) {
        const enT = enTienda && g.canal !== 'locales', soloT = enT && g.canal === 'tienda';
        await client.query(`INSERT INTO promociones (nombre, tipo, valor, aplica_a, productos_ids, categorias, nx, ny, mismo_producto, combinable, fecha_inicio, fecha_fin, activo, en_tienda, local_id, solo_tienda)
          VALUES ($1, 'nxm', 0, 'productos', $2, '{}', $3, $4, FALSE, FALSE, $5, $6, TRUE, $7, $8, $9)`,
          [(nombre + ' · ' + (g.etiqueta || g.nxm.nx + 'x' + g.nxm.ny)).slice(0, 120), g.productos, g.nxm.nx, g.nxm.ny, b.desde, b.hasta, enT, soloT ? null : g.local, soloT]);
        continue;
      }
      const tiendaOk = enTienda && !g.combo && !['credito', 'debito'].includes(g.pago) && g.canal !== 'locales';
      const soloTienda = tiendaOk && (g.canal === 'tienda' || g.pago === 'mercadopago');
      if (!tiendaOk && (g.canal === 'tienda' || g.pago === 'mercadopago')) continue;
      await client.query(`INSERT INTO promociones (nombre, tipo, valor, aplica_a, productos_ids, categorias, mismo_producto, medio_pago_tipo, sin_medio_pago, combinable, fecha_inicio, fecha_fin, activo, en_tienda, local_id, combo_cantidades, solo_tienda)
        VALUES ($1, $10, $2, 'productos', $3, '{}', TRUE, $4, $5, FALSE, $6, $7, TRUE, $8, $9, $11, $12)`,
        [(nombre + ' · ' + (g.etiqueta || g.pct + '% OFF' + txt)).slice(0, 120), g.pct, g.productos, g.pago, g.sin, b.desde, b.hasta, tiendaOk, soloTienda ? null : g.local,
          g.combo ? 'combo' : 'descuento', g.combo ? JSON.stringify(g.cantidades || {}) : null, soloTienda]);
    }
    // Combos en la tienda online: con precio especial y solo entre las fechas del evento (reemplaza los de este evento)
    let combosTienda = 0;
    if (Array.isArray(b.combos_tienda) && enTienda) {
      const tiendaLib = require('../lib/tienda');
      await tiendaLib.asegurar();
      const pref = 'cy' + nombre.toLowerCase().normalize('NFD').replace(/[^a-z0-9]/g, '').slice(0, 6);
      const c = (await client.query('SELECT ofertas FROM tienda_config WHERE id = 1')).rows[0] || {};
      const o = tiendaLib.ofertasDe(c);
      const nuevos = b.combos_tienda.slice(0, 40).map((x, i) => ({ id: (pref + String(x.id || i).replace(/[^a-z0-9]/gi, '')).slice(0, 20), nombre: String(x.nombre || 'Combo').slice(0, 60),
        productos: x.productos, cantidades: x.cantidades || {}, precio: Math.round(parseFloat(x.precio) || 0), cuotas: parseInt(x.cuotas) || 0, activo: true, desde: b.desde, hasta: b.hasta }));
      const otros = o.combos.filter(x => !String(x.id).startsWith(pref));
      // Los del evento van primero: si hay muchos combos guardados, los que se pierden son los viejos
      const todos = tiendaLib.ofertasDe({ ofertas: { dia: o.dia, combos: [...nuevos, ...otros] } });
      await client.query('UPDATE tienda_config SET ofertas = $1 WHERE id = 1', [JSON.stringify({ ...(c.ofertas || {}), dia: (c.ofertas || {}).dia || o.dia, combos: todos.combos })]);
      combosTienda = todos.combos.filter(x => String(x.id).startsWith(pref)).length;
    }
    let sector = false;
    if (b.sector && enTienda) {
      const tienda = require('../lib/tienda');
      await tienda.asegurar();
      const todos = [...new Set(grupos.flatMap(g => g.productos))].slice(0, 300);
      const c = (await client.query('SELECT sectores FROM tienda_config WHERE id = 1')).rows[0];
      const id = 'liq' + nombre.toLowerCase().normalize('NFD').replace(/[^a-z0-9]/g, '').slice(0, 14);
      const otros = ((c && c.sectores) || []).filter(x => x.id !== id);
      if (otros.length >= 12) throw Object.assign(new Error('La tienda ya tiene 12 sectores: borrá alguno en Portada y sectores'), { status: 400 });
      const nuevo = { id, nombre: ('⚡ ' + nombre).slice(0, 40), categorias: [], productos: todos, combos: [], desde: b.desde, hasta: b.hasta };
      await client.query('UPDATE tienda_config SET sectores = $1 WHERE id = 1', [JSON.stringify([nuevo, ...otros])]);
      sector = true;
    }
    await client.query('COMMIT');
    res.status(201).json({ creadas: grupos.length, reemplazadas: viejas.rows.length, sector, combos_tienda: combosTienda });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[promos] liquidacion:', e.message);
    res.status(e.status || 500).json({ error: e.status ? e.message : 'No se pudieron crear las ofertas' });
  } finally { client.release(); }
});

module.exports = router;
module.exports.leerRutinaCuotas = leerRutinaCuotas;