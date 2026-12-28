// 📆 Agenda de pagos: una lista de lo que hay que pagar cada mes (principio, mitad y fin de mes, y e-cheqs)
// para ir tildando lo que ya se pagó. Es solo un recordatorio: NO carga gastos ni movimientos, no suma ni
// resta nada en Finanzas ni en la Caja. Los pagos "todos los meses" aparecen en cada mes desde que se
// cargan; los de una sola vez (y los e-cheqs) solo en su mes. Tildar un pago queda anotado por mes.
const express = require('express');
const pool = require('../config/database');
const { porNegocio } = require('../lib/contexto');

const router = express.Router();

const PERMISO = 'agenda_pagos.ver';
const GRUPOS = ['inicio', 'mitad', 'fin', 'echeq'];

async function puede(req) {
  const u = req.usuario || {};
  if (['jefe', 'admin', 'administrativo'].includes(u.rol) || Number(u.rol_id) === 1) return true;
  try { return (await pool.query('SELECT 1 FROM permisos_usuario WHERE usuario_id = $1 AND permiso = $2', [u.id, PERMISO])).rows.length > 0; } catch (e) { return false; }
}
router.use((req, res, next) => puede(req).then(ok => ok ? next() : res.status(403).json({ error: 'No tenés permiso para la agenda de pagos' })).catch(() => res.status(403).json({ error: 'No tenés permiso para la agenda de pagos' })));

const listo = porNegocio(false);
async function asegurar() {
  if (listo.get()) return;
  // periodo = anio * 12 + (mes - 1): un número por mes, para comparar "desde" y "hasta" fácil
  await pool.query(`CREATE TABLE IF NOT EXISTS agenda_pagos (
    id SERIAL PRIMARY KEY,
    nombre TEXT NOT NULL,
    grupo TEXT NOT NULL DEFAULT 'inicio',
    dia INT,
    fecha DATE,
    monto NUMERIC(14,2),
    nota TEXT,
    recurrente BOOLEAN NOT NULL DEFAULT TRUE,
    desde INT NOT NULL,
    hasta INT,
    usuario_nombre TEXT,
    creado_en TIMESTAMP NOT NULL DEFAULT NOW())`);
  await pool.query(`CREATE TABLE IF NOT EXISTS agenda_pagos_hechos (
    pago_id INT NOT NULL REFERENCES agenda_pagos(id) ON DELETE CASCADE,
    periodo INT NOT NULL,
    pagado_en TIMESTAMP NOT NULL DEFAULT NOW(),
    usuario_nombre TEXT,
    PRIMARY KEY (pago_id, periodo))`);
  // Nota de un mes (se escribe en la tarjetita: "pagado por transferencia", "comprobante en el WhatsApp"...)
  await pool.query(`CREATE TABLE IF NOT EXISTS agenda_pagos_notas (
    pago_id INT NOT NULL REFERENCES agenda_pagos(id) ON DELETE CASCADE,
    periodo INT NOT NULL,
    nota TEXT NOT NULL,
    usuario_nombre TEXT,
    actualizado_en TIMESTAMP NOT NULL DEFAULT NOW(),
    PRIMARY KEY (pago_id, periodo))`);
  // Un pago de todos los meses que se movió de día solo en un mes (arrastrándolo en el calendario)
  await pool.query(`CREATE TABLE IF NOT EXISTS agenda_pagos_dia_mes (
    pago_id INT NOT NULL REFERENCES agenda_pagos(id) ON DELETE CASCADE,
    periodo INT NOT NULL,
    dia INT NOT NULL,
    PRIMARY KEY (pago_id, periodo))`);
  listo.set(true);
}

const periodoDe = (anio, mes) => anio * 12 + (mes - 1);
function mesPedido(q) {
  const hoy = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Argentina/Buenos_Aires' }));
  let anio = parseInt(q.anio), mes = parseInt(q.mes);
  if (!(anio > 2000 && anio < 2200) || !(mes >= 1 && mes <= 12)) { anio = hoy.getFullYear(); mes = hoy.getMonth() + 1; }
  return { anio, mes, periodo: periodoDe(anio, mes) };
}
async function nombreUsuario(req) {
  try { const r = await pool.query('SELECT nombre FROM usuarios WHERE id = $1', [req.usuario.id]); return r.rows[0] ? r.rows[0].nombre : (req.usuario.nombre || null); } catch (e) { return null; }
}
const texto = (v, max) => { const s = String(v == null ? '' : v).trim(); return s ? s.slice(0, max) : null; };
const montoDe = (v) => { const n = parseFloat(String(v == null ? '' : v).replace(/\./g, '').replace(',', '.')); return Number.isFinite(n) && n > 0 ? n : null; };
const diaDe = (v) => { const n = parseInt(v); return n >= 1 && n <= 31 ? n : null; };
const fechaDe = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : null;
// Si no eligieron grupo pero pusieron el día, se ubica solo
const grupoPorDia = (d) => (d <= 10 ? 'inicio' : d <= 20 ? 'mitad' : 'fin');

router.get('/', async (req, res) => {
  try {
    await asegurar();
    const m = mesPedido(req.query);
    const r = await pool.query(`
      SELECT p.id, p.nombre, p.grupo, p.dia, to_char(p.fecha, 'YYYY-MM-DD') AS fecha, p.monto, p.nota, p.recurrente,
             h.pagado_en, h.usuario_nombre AS pagado_por, dm.dia AS dia_mes, n.nota AS nota_mes, n.usuario_nombre AS nota_por
      FROM agenda_pagos p
      LEFT JOIN agenda_pagos_notas n ON n.pago_id = p.id AND n.periodo = $1
      LEFT JOIN agenda_pagos_hechos h ON h.pago_id = p.id AND h.periodo = $1
      LEFT JOIN agenda_pagos_dia_mes dm ON dm.pago_id = p.id AND dm.periodo = $1
      WHERE p.desde <= $1 AND (p.hasta IS NULL OR p.hasta >= $1)
      ORDER BY p.grupo, COALESCE(dm.dia, EXTRACT(DAY FROM p.fecha)::int, p.dia, 99), p.nombre`, [m.periodo]);
    res.json({
      anio: m.anio, mes: m.mes,
      pagos: r.rows.map(p => ({ ...p, monto: p.monto == null ? null : parseFloat(p.monto), pagado: !!p.pagado_en })),
    });
  } catch (e) { console.error('[agenda pagos] lista:', e.message); res.status(500).json({ error: 'No se pudo cargar la agenda de pagos' }); }
});

// Sugerencias (solo el dueño, porque muestra montos de Finanzas): los gastos que se repitieron en los últimos
// 3 meses cerrados (alquiler, servicios, sueldos, impuestos...), con el día del mes en que se suelen pagar y el
// monto promedio. Solo se LEEN los egresos; no se cambia nada. Los que ya están en la agenda no se sugieren.
router.get('/sugerencias', async (req, res) => {
  const u = req.usuario || {};
  if (!(u.rol === 'jefe' || Number(u.rol_id) === 1)) return res.json({ sugerencias: [] });
  try {
    await asegurar();
    const r = await pool.query(`
      WITH e AS (
        SELECT cc.nombre, m.importe, (m.creado_en AT TIME ZONE 'America/Argentina/Buenos_Aires') AS f
        FROM movimientos_caja m JOIN categorias_costo cc ON cc.id = m.categoria_id
        WHERE m.tipo = 'E' AND COALESCE(m.anulado, false) = false AND cc.tipo IN ('fijo', 'administrativo', 'sueldo')
          AND m.creado_en >= date_trunc('month', NOW() AT TIME ZONE 'America/Argentina/Buenos_Aires') - INTERVAL '3 months'
          AND m.creado_en < date_trunc('month', NOW() AT TIME ZONE 'America/Argentina/Buenos_Aires'))
      SELECT nombre, COUNT(DISTINCT date_trunc('month', f))::int AS meses,
             percentile_disc(0.5) WITHIN GROUP (ORDER BY EXTRACT(DAY FROM f)::int) AS dia,
             SUM(importe) / COUNT(DISTINCT date_trunc('month', f)) AS promedio
      FROM e GROUP BY nombre HAVING COUNT(DISTINCT date_trunc('month', f)) >= 2
      ORDER BY dia, nombre`);
    const ya = new Set((await pool.query('SELECT lower(nombre) AS n FROM agenda_pagos WHERE hasta IS NULL')).rows.map(x => x.n));
    res.json({
      sugerencias: r.rows.filter(x => !ya.has(String(x.nombre).toLowerCase())).map(x => ({
        nombre: x.nombre, dia: parseInt(x.dia) || null, grupo: grupoPorDia(parseInt(x.dia) || 1), meses: x.meses, monto: Math.round(parseFloat(x.promedio) || 0),
      })),
    });
  } catch (e) { console.error('[agenda pagos] sugerencias:', e.message); res.json({ sugerencias: [] }); }
});

function datosDe(b, m) {
  const fecha = fechaDe(b.fecha);
  const dia = diaDe(b.dia) || (fecha ? parseInt(fecha.slice(8, 10)) : null);
  let grupo = GRUPOS.includes(b.grupo) ? b.grupo : (dia ? grupoPorDia(dia) : 'inicio');
  // Un e-cheq es de una sola vez y cae en el mes de su fecha
  const recurrente = grupo === 'echeq' ? false : b.recurrente !== false;
  let desde = m.periodo;
  if (fecha && !recurrente) desde = periodoDe(parseInt(fecha.slice(0, 4)), parseInt(fecha.slice(5, 7)));
  return { nombre: texto(b.nombre, 120), grupo, dia, fecha, monto: montoDe(b.monto), nota: texto(b.nota, 300), recurrente, desde, hasta: recurrente ? null : desde };
}

router.post('/', async (req, res) => {
  try {
    await asegurar();
    const b = req.body || {};
    const d = datosDe(b, mesPedido(b));
    if (!d.nombre) return res.status(400).json({ error: 'Poné qué hay que pagar' });
    if (d.grupo === 'echeq' && !d.fecha) return res.status(400).json({ error: 'Al e-cheq ponele la fecha de cobro' });
    const r = await pool.query(`INSERT INTO agenda_pagos (nombre, grupo, dia, fecha, monto, nota, recurrente, desde, hasta, usuario_nombre)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
      [d.nombre, d.grupo, d.dia, d.fecha, d.monto, d.nota, d.recurrente, d.desde, d.hasta, await nombreUsuario(req)]);
    res.json({ ok: true, id: r.rows[0].id });
  } catch (e) { console.error('[agenda pagos] crear:', e.message); res.status(500).json({ error: 'No se pudo guardar' }); }
});

// Editar: cambia el nombre, el monto, el día, etc. (en todos los meses donde aparece)
router.put('/:id', async (req, res) => {
  try {
    await asegurar();
    const id = parseInt(req.params.id);
    const ant = (await pool.query('SELECT * FROM agenda_pagos WHERE id = $1', [id])).rows[0];
    if (!ant) return res.status(404).json({ error: 'Ese pago ya no está' });
    const b = req.body || {};
    const d = datosDe({ ...b, recurrente: b.recurrente === undefined ? ant.recurrente : b.recurrente }, { periodo: ant.desde });
    if (!d.nombre) return res.status(400).json({ error: 'Poné qué hay que pagar' });
    if (d.grupo === 'echeq' && !d.fecha) return res.status(400).json({ error: 'Al e-cheq ponele la fecha de cobro' });
    // Si sigue siendo de todos los meses, se respeta desde cuándo estaba (y si ya se había dado de baja)
    const desde = d.recurrente ? ant.desde : d.desde;
    const hasta = d.recurrente ? (ant.recurrente ? ant.hasta : null) : d.hasta;
    await pool.query(`UPDATE agenda_pagos SET nombre = $1, grupo = $2, dia = $3, fecha = $4, monto = $5, nota = $6, recurrente = $7, desde = $8, hasta = $9 WHERE id = $10`,
      [d.nombre, d.grupo, d.dia, d.fecha, d.monto, d.nota, d.recurrente, desde, hasta, id]);
    res.json({ ok: true });
  } catch (e) { console.error('[agenda pagos] editar:', e.message); res.status(500).json({ error: 'No se pudo guardar' }); }
});

// Tildar / destildar un pago en un mes
router.post('/:id/pagado', async (req, res) => {
  try {
    await asegurar();
    const id = parseInt(req.params.id);
    const m = mesPedido(req.body || {});
    if (req.body && req.body.pagado === false) {
      await pool.query('DELETE FROM agenda_pagos_hechos WHERE pago_id = $1 AND periodo = $2', [id, m.periodo]);
    } else {
      const existe = (await pool.query('SELECT 1 FROM agenda_pagos WHERE id = $1', [id])).rows.length;
      if (!existe) return res.status(404).json({ error: 'Ese pago ya no está' });
      await pool.query(`INSERT INTO agenda_pagos_hechos (pago_id, periodo, usuario_nombre) VALUES ($1, $2, $3) ON CONFLICT (pago_id, periodo) DO NOTHING`,
        [id, m.periodo, await nombreUsuario(req)]);
    }
    res.json({ ok: true });
  } catch (e) { console.error('[agenda pagos] tildar:', e.message); res.status(500).json({ error: 'No se pudo guardar' }); }
});

// Nota del mes en la tarjetita (vacía = se borra)
router.post('/:id/nota', async (req, res) => {
  try {
    await asegurar();
    const id = parseInt(req.params.id);
    const m = mesPedido(req.body || {});
    const nota = texto(req.body && req.body.nota, 1000);
    if (!nota) await pool.query('DELETE FROM agenda_pagos_notas WHERE pago_id = $1 AND periodo = $2', [id, m.periodo]);
    else {
      if (!(await pool.query('SELECT 1 FROM agenda_pagos WHERE id = $1', [id])).rows.length) return res.status(404).json({ error: 'Ese pago ya no está' });
      await pool.query(`INSERT INTO agenda_pagos_notas (pago_id, periodo, nota, usuario_nombre) VALUES ($1, $2, $3, $4)
        ON CONFLICT (pago_id, periodo) DO UPDATE SET nota = EXCLUDED.nota, usuario_nombre = EXCLUDED.usuario_nombre, actualizado_en = NOW()`, [id, m.periodo, nota, await nombreUsuario(req)]);
    }
    res.json({ ok: true });
  } catch (e) { console.error('[agenda pagos] nota:', e.message); res.status(500).json({ error: 'No se pudo guardar la nota' }); }
});

// Mover de día (arrastrando la tarjetita en el calendario). Un pago de todos los meses puede moverse solo en
// este mes (solo_mes) o para siempre; uno de una sola vez o un e-cheq cambia su fecha dentro del mismo mes.
router.post('/:id/mover', async (req, res) => {
  try {
    await asegurar();
    const id = parseInt(req.params.id);
    const b = req.body || {};
    const m = mesPedido(b);
    const dia = diaDe(b.dia);
    if (!dia) return res.status(400).json({ error: 'Elegí un día' });
    const p = (await pool.query('SELECT * FROM agenda_pagos WHERE id = $1', [id])).rows[0];
    if (!p) return res.status(404).json({ error: 'Ese pago ya no está' });
    if (p.recurrente && b.solo_mes) {
      await pool.query(`INSERT INTO agenda_pagos_dia_mes (pago_id, periodo, dia) VALUES ($1, $2, $3)
        ON CONFLICT (pago_id, periodo) DO UPDATE SET dia = EXCLUDED.dia`, [id, m.periodo, dia]);
      return res.json({ ok: true });
    }
    await pool.query('DELETE FROM agenda_pagos_dia_mes WHERE pago_id = $1 AND periodo = $2', [id, m.periodo]);
    if (p.grupo === 'echeq' || (!p.recurrente && p.fecha)) {
      const fecha = m.anio + '-' + String(m.mes).padStart(2, '0') + '-' + String(dia).padStart(2, '0');
      await pool.query(`UPDATE agenda_pagos SET fecha = $1::date, dia = $2 WHERE id = $3`, [fecha, dia, id]);
    } else {
      await pool.query('UPDATE agenda_pagos SET dia = $1, grupo = $2 WHERE id = $3', [dia, grupoPorDia(dia), id]);
    }
    res.json({ ok: true });
  } catch (e) { console.error('[agenda pagos] mover:', e.message); res.status(500).json({ error: 'No se pudo mover (¿ese mes tiene ese día?)' }); }
});

// Quitar: si es de todos los meses deja de aparecer desde este mes (los meses anteriores quedan como estaban);
// si es de una sola vez se borra.
router.delete('/:id', async (req, res) => {
  try {
    await asegurar();
    const id = parseInt(req.params.id);
    const m = mesPedido(req.query);
    const p = (await pool.query('SELECT recurrente, desde FROM agenda_pagos WHERE id = $1', [id])).rows[0];
    if (!p) return res.json({ ok: true });
    if (!p.recurrente || p.desde >= m.periodo) await pool.query('DELETE FROM agenda_pagos WHERE id = $1', [id]);
    else {
      await pool.query('UPDATE agenda_pagos SET hasta = $1 WHERE id = $2', [m.periodo - 1, id]);
      await pool.query('DELETE FROM agenda_pagos_hechos WHERE pago_id = $1 AND periodo >= $2', [id, m.periodo]);
    }
    res.json({ ok: true });
  } catch (e) { console.error('[agenda pagos] quitar:', e.message); res.status(500).json({ error: 'No se pudo quitar' }); }
});

module.exports = router;
