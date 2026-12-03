const express = require('express');
const router = express.Router();
const pool = require('../config/database');
const tienda = require('../lib/tienda');
const K = require('../lib/canchas');

// Canchas (dentro de Lumiere): canchas y horario del complejo, agenda de turnos y la pagina publica
// de reservas. La parte publica esta en routes/reservasPublica.js. Ver lib/canchas.js.

const esJefe = (req) => req.usuario && ['jefe', 'admin', 'administrativo'].includes(req.usuario.rol);
const SLUG_OK = /^[a-z0-9][a-z0-9-]{2,40}$/;
const negId = (req) => (req.negocio ? req.negocio.id : 1);
async function nombreUsuario(req) {
  try { const r = await pool.query('SELECT nombre FROM usuarios WHERE id = $1', [req.usuario.id]); return r.rows[0] ? r.rows[0].nombre : null; } catch (e) { return null; }
}

// ---------- Configuracion: horario, canchas y pagina de reservas ----------
router.get('/config', async (req, res) => {
  try {
    const c = await K.leerConfig();
    const slug = await tienda.slugDeNegocio(negId(req)).catch(() => null);
    const neg = (await pool.query('SELECT nombre_negocio FROM configuracion_negocio LIMIT 1').catch(() => ({ rows: [] }))).rows[0] || {};
    const sugerido = String(neg.nombre_negocio || 'mi-complejo').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'mi-complejo';
    res.json({ ...c, slug, slug_sugerido: sugerido, nombre_negocio: neg.nombre_negocio || '', canchas: await K.listaCanchas(false) });
  } catch (e) { console.error('[canchas] config:', e.message); res.status(500).json({ error: 'No se pudo leer la configuración' }); }
});

router.put('/config', async (req, res) => {
  try {
    if (!esJefe(req)) return res.status(403).json({ error: 'Solo el dueño o la administración pueden cambiar esto' });
    await K.asegurar();
    const b = req.body || {};
    const desde = K.hhmm(b.hora_desde, '08:00'), hasta = K.hhmm(b.hora_hasta, '24:00');
    const duracion = [30, 45, 60, 90, 120].includes(parseInt(b.duracion)) ? parseInt(b.duracion) : 90;
    const intervalo = [15, 30, 60, 90].includes(parseInt(b.intervalo)) ? parseInt(b.intervalo) : 30;
    // La direccion de la pagina: si el negocio ya tiene una (la de su tienda online) se usa esa
    let slug = await tienda.slugDeNegocio(negId(req)).catch(() => null);
    if (!slug && b.online) {
      const pedido = String(b.slug || '').trim().toLowerCase();
      if (!SLUG_OK.test(pedido)) return res.status(400).json({ error: 'Elegí la dirección de la página: solo letras, números y guiones (ej: padel-del-sur)' });
      if (!(await tienda.guardarSlug(pedido, negId(req)))) return res.status(400).json({ error: 'Esa dirección ya la usa otro negocio. Probá con otra.' });
      slug = pedido;
    }
    // Seña: la decide el dueño. Con Mercado Pago tiene que estar conectada la cuenta; con transferencia, el alias o CBU
    const senaModo = ['mp', 'transferencia'].includes(b.sena_modo) ? b.sena_modo : 'no';
    const senaTipo = b.sena_tipo === 'monto' ? 'monto' : 'pct';
    const senaValor = Math.max(0, K.num(b.sena_valor));
    const transf = String(b.transferencia_datos || '').trim().slice(0, 300);
    if (senaModo !== 'no' && !(senaValor > 0)) return res.status(400).json({ error: 'Poné de cuánto es la seña' });
    if (senaModo === 'transferencia' && !transf) return res.status(400).json({ error: 'Para cobrar la seña por transferencia, escribí el alias o CBU y el titular' });
    if (senaModo === 'mp') {
      let ok = false;
      try { const { ayudaMP } = require('./mercadopago'); await ayudaMP.asegurar(); ok = !!(await ayudaMP.token()); } catch (e) {}
      if (!ok) return res.status(400).json({ error: 'Para cobrar la seña con Mercado Pago, primero conectá tu cuenta en Configuración → Mercado Pago', sin_mp: true });
    }
    await pool.query('UPDATE canch_config SET sena_modo=$1, sena_tipo=$2, sena_valor=$3, sena_minutos=$4, transferencia_datos=$5 WHERE id = 1',
      [senaModo, senaTipo, senaTipo === 'pct' ? Math.min(100, senaValor) : senaValor, Math.min(1440, Math.max(5, parseInt(b.sena_minutos) || 30)), transf || null]);
    // Apariencia: logo y portada como imagen chica (la achica el navegador), colores y deporte
    const img = (x, max) => /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(String(x || '')) && String(x).length < max ? String(x) : null;
    await pool.query('UPDATE canch_config SET logo=$1, portada=$2, acento=$3, deporte=$4 WHERE id = 1',
      [img(b.logo, 500000), img(b.portada, 1500000), /^#[0-9a-f]{6}$/i.test(String(b.acento || '')) ? b.acento : null, ['padel', 'futbol', 'tenis', 'otro'].includes(b.deporte) ? b.deporte : 'padel']);
    await pool.query(`UPDATE canch_config SET hora_desde=$1, hora_hasta=$2, duracion=$3, intervalo=$4, online=$5, titulo=$6, mensaje=$7, whatsapp=$8, color=$9, dias_adelante=$10, cancelar_horas=$11 WHERE id = 1`,
      [desde, hasta, duracion, intervalo, !!b.online, String(b.titulo || '').trim().slice(0, 80) || null, String(b.mensaje || '').trim().slice(0, 300) || null,
        String(b.whatsapp || '').replace(/\D/g, '').slice(0, 20) || null, /^#[0-9a-f]{6}$/i.test(String(b.color || '')) ? b.color : null,
        Math.min(60, Math.max(1, parseInt(b.dias_adelante) || 14)), Math.min(72, Math.max(0, parseInt(b.cancelar_horas) || 0))]);
    res.json({ ok: true, slug });
  } catch (e) { console.error('[canchas] guardar config:', e.message); res.status(500).json({ error: 'No se pudo guardar' }); }
});

router.post('/canchas', async (req, res) => {
  try {
    if (!esJefe(req)) return res.status(403).json({ error: 'Solo el dueño o la administración pueden cambiar las canchas' });
    await K.asegurar();
    const b = req.body || {};
    const nombre = String(b.nombre || '').trim().slice(0, 60);
    if (!nombre) return res.status(400).json({ error: 'Poné el nombre de la cancha' });
    const vals = [nombre, String(b.detalle || '').trim().slice(0, 80) || null, Math.max(0, K.num(b.precio)), b.online !== false, parseInt(b.orden) || 0];
    if (parseInt(b.id)) await pool.query('UPDATE canch_canchas SET nombre=$1, detalle=$2, precio=$3, online=$4, orden=$5 WHERE id=$6', [...vals, parseInt(b.id)]);
    else await pool.query('INSERT INTO canch_canchas (nombre, detalle, precio, online, orden) VALUES ($1,$2,$3,$4,$5)', vals);
    res.json(await K.listaCanchas(false));
  } catch (e) { console.error('[canchas] cancha:', e.message); res.status(500).json({ error: 'No se pudo guardar la cancha' }); }
});
router.delete('/canchas/:id', async (req, res) => {
  try {
    if (!esJefe(req)) return res.status(403).json({ error: 'Solo el dueño o la administración pueden cambiar las canchas' });
    await K.asegurar();
    await pool.query('UPDATE canch_canchas SET activa = FALSE WHERE id = $1', [parseInt(req.params.id)]);
    res.json(await K.listaCanchas(false));
  } catch (e) { res.status(500).json({ error: 'No se pudo sacar la cancha' }); }
});

// ---------- Agenda ----------
router.get('/agenda', async (req, res) => {
  try {
    await K.asegurar();
    const fecha = K.fechaOk(req.query.fecha) ? req.query.fecha : K.isoDia(K.ahoraAR());
    await K.vencerSenas().catch(() => {});
    const cfg = await K.leerConfig();
    const { desde, hasta } = K.rango(cfg);
    // Entra todo lo que toca el horario del dia (tambien lo que pasa la medianoche)
    const r = await pool.query(`${K.SELECT} WHERE r.inicio < $2::timestamp AND r.fin > $1::timestamp ORDER BY r.inicio`,
      [K.fechaHora(fecha, Math.min(desde, 0)), K.fechaHora(fecha, Math.max(hasta, 1440))]);
    res.json({ fecha, desde, hasta, duracion: cfg.duracion, intervalo: cfg.intervalo, canchas: await K.listaCanchas(false), reservas: r.rows.map(K.fmt) });
  } catch (e) { console.error('[canchas] agenda:', e.message); res.status(500).json({ error: 'No se pudo cargar la agenda' }); }
});

// Reservas online que todavia nadie vio en Lumiere (para el aviso)
router.get('/nuevas', async (req, res) => {
  try {
    await K.asegurar();
    const r = await pool.query(`${K.SELECT} WHERE NOT r.visto AND r.estado <> 'cancelado' ORDER BY r.creado_en DESC LIMIT 20`);
    res.json(r.rows.map(K.fmt));
  } catch (e) { res.json([]); }
});
router.put('/nuevas/vistas', async (req, res) => {
  try { await K.asegurar(); await pool.query('UPDATE canch_reservas SET visto = TRUE WHERE NOT visto'); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: 'No se pudo marcar' }); }
});

router.get('/reservas/:id', async (req, res) => {
  try {
    await K.asegurar();
    let r = (await pool.query(`${K.SELECT} WHERE r.id = $1`, [parseInt(req.params.id)])).rows[0];
    if (r && r.sena_estado === 'pendiente' && r.sena_medio === 'mp') { await K.revisarSenaMP(r); r = (await pool.query(`${K.SELECT} WHERE r.id = $1`, [r.id])).rows[0]; }
    if (!r) return res.status(404).json({ error: 'No se encontró la reserva' });
    res.json(K.fmt(r));
  } catch (e) { res.status(500).json({ error: 'No se pudo leer la reserva' }); }
});

// Nueva reserva desde la agenda. semanas > 1 = turno fijo (la misma cancha y hora, N semanas seguidas)
router.post('/reservas', async (req, res) => {
  try {
    await K.asegurar();
    const b = req.body || {};
    const cancha = (await pool.query('SELECT * FROM canch_canchas WHERE id = $1 AND activa', [parseInt(b.cancha_id)])).rows[0];
    if (!cancha) return res.status(400).json({ error: 'Elegí la cancha' });
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(String(b.inicio || ''))) return res.status(400).json({ error: 'Elegí el día y la hora' });
    let cliente_id = parseInt(b.cliente_id) || null, nombre = String(b.nombre || '').trim().slice(0, 120), tel = String(b.telefono || '').trim().slice(0, 40);
    if (cliente_id) {
      const c = (await pool.query('SELECT nombre, telefono FROM clientes WHERE id = $1', [cliente_id])).rows[0];
      if (!c) cliente_id = null; else { nombre = nombre || c.nombre; tel = tel || c.telefono || ''; }
    }
    if (!nombre) return res.status(400).json({ error: 'Escribí a nombre de quién es la reserva' });
    const cfg = await K.leerConfig();
    const duracion = Math.min(300, Math.max(30, parseInt(b.duracion) || cfg.duracion || 90));
    const precio = b.precio !== undefined && b.precio !== '' && b.precio !== null ? Math.max(0, K.num(b.precio)) : K.num(cancha.precio);
    const semanas = Math.min(26, Math.max(1, parseInt(b.semanas) || 1));
    const grupo = semanas > 1 ? 'F' + Date.now().toString(36) : null;
    const quien = await nombreUsuario(req);
    const base = String(b.inicio).slice(0, 10), hora = String(b.inicio).slice(11, 16) + ':00';
    const hechas = [], ocupadas = [];
    for (let s = 0; s < semanas; s++) {
      const dia = K.sumarDias(base, 7 * s);
      const r = await K.crear({ cancha_id: cancha.id, inicio: dia + ' ' + hora, duracion, nombre, telefono: tel, cliente_id, precio, nota: String(b.nota || '').trim().slice(0, 300), origen: 'local', creado_por: quien, grupo });
      if (r.error) { if (s === 0) return res.status(409).json(r); ocupadas.push(dia); } else hechas.push(r.id);
    }
    res.status(201).json({ ok: true, ids: hechas, ocupadas });
  } catch (e) { console.error('[canchas] nueva reserva:', e.message); res.status(500).json({ error: 'No se pudo guardar la reserva' }); }
});

// Cambiar estado / nota / precio. todas=1 en un turno fijo: cancela tambien las semanas que siguen
router.put('/reservas/:id', async (req, res) => {
  try {
    await K.asegurar();
    const b = req.body || {}, id = parseInt(req.params.id);
    const r = (await pool.query('SELECT * FROM canch_reservas WHERE id = $1', [id])).rows[0];
    if (!r) return res.status(404).json({ error: 'No se encontró la reserva' });
    if (b.estado !== undefined) {
      if (!K.ESTADOS.includes(b.estado)) return res.status(400).json({ error: 'Estado no válido' });
      // Volver a activar una cancelada: solo si la cancha sigue libre
      if (['cancelado', 'ausente'].includes(r.estado) && !['cancelado', 'ausente'].includes(b.estado)) {
        const choca = (await pool.query(`SELECT 1 FROM canch_reservas WHERE cancha_id = $1 AND id <> $2 AND estado NOT IN ${K.LIBERAN} AND inicio < $4 AND fin > $3 LIMIT 1`, [r.cancha_id, id, r.inicio, r.fin])).rows[0];
        if (choca) return res.status(409).json({ error: 'Ese horario ya lo tomó otra reserva' });
      }
      if (b.estado === 'cancelado' && b.todas && r.grupo) await pool.query(`UPDATE canch_reservas SET estado = 'cancelado' WHERE grupo = $1 AND inicio >= $2 AND estado <> 'cancelado'`, [r.grupo, r.inicio]);
      else await pool.query('UPDATE canch_reservas SET estado = $1, visto = TRUE WHERE id = $2', [b.estado, id]);
    }
    if (b.visto === true) await pool.query('UPDATE canch_reservas SET visto = TRUE WHERE id = $1', [id]);
    // La seña llegó (transferencia, efectivo…): queda confirmada y ya no vence
    if (b.sena_pagada === true) await pool.query(`UPDATE canch_reservas SET sena_estado = 'pagada', vence_en = NULL, visto = TRUE WHERE id = $1 AND sena IS NOT NULL`, [id]);
    if (b.nota !== undefined) await pool.query('UPDATE canch_reservas SET nota = $1 WHERE id = $2', [String(b.nota || '').trim().slice(0, 300) || null, id]);
    if (b.precio !== undefined) await pool.query('UPDATE canch_reservas SET precio = $1 WHERE id = $2', [Math.max(0, K.num(b.precio)), id]);
    res.json(K.fmt((await pool.query(`${K.SELECT} WHERE r.id = $1`, [id])).rows[0]));
  } catch (e) { console.error('[canchas] cambiar reserva:', e.message); res.status(500).json({ error: 'No se pudo cambiar la reserva' }); }
});

// Lo llama el Punto de Venta al cobrar el turno de la cancha
router.put('/reservas/:id/cobrado', async (req, res) => {
  try {
    await K.asegurar();
    await pool.query(`UPDATE canch_reservas SET venta_id = $1, estado = CASE WHEN estado IN ('reservado','confirmado') THEN 'presente' ELSE estado END, visto = TRUE WHERE id = $2`,
      [parseInt(req.body && req.body.venta_id) || null, parseInt(req.params.id)]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: 'No se pudo marcar como cobrado' }); }
});

module.exports = router;
