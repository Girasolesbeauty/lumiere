const express = require('express');
const router = express.Router();
const pool = require('../config/database');
const tienda = require('../lib/tienda');
const K = require('../lib/canchas');
const wa = require('../lib/whatsappOficial');
const mensajeria = require('../lib/mensajeria');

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
    const { wa_token, ...sinToken } = c; // el token de WhatsApp no vuelve nunca al navegador
    res.json({ ...sinToken, horarios: K.horariosDe(c), cerrados: (Array.isArray(c.cerrados) ? c.cerrados : []).filter(x => x && x.fecha >= K.isoDia(K.ahoraAR())), slug, slug_sugerido: sugerido, nombre_negocio: neg.nombre_negocio || '', canchas: await K.listaCanchas(false) });
  } catch (e) { console.error('[canchas] config:', e.message); res.status(500).json({ error: 'No se pudo leer la configuración' }); }
});

router.put('/config', async (req, res) => {
  try {
    if (!esJefe(req)) return res.status(403).json({ error: 'Solo el dueño o la administración pueden cambiar esto' });
    await K.asegurar();
    const b = req.body || {};
    let desde = K.hhmm(b.hora_desde, '08:00'), hasta = K.hhmm(b.hora_hasta, '24:00');
    const duracion = [30, 45, 60, 90, 120, 150, 180].includes(parseInt(b.duracion)) ? parseInt(b.duracion) : 90;
    const intervalo = [15, 30, 60, 90, 120, 150, 180].includes(parseInt(b.intervalo)) ? parseInt(b.intervalo) : 30;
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
    if (Array.isArray(b.horarios) && b.horarios.length === 7) {
      const hs = b.horarios.map(x => ({ abierto: !!(x && x.abierto), desde: K.hhmm(x && x.desde, '08:00'), hasta: K.hhmm(x && x.hasta, '24:00') }));
      await pool.query('UPDATE canch_config SET horarios = $1 WHERE id = 1', [JSON.stringify(hs)]);
      // El horario general (el de la grilla cuando un dia esta cerrado) va de la apertura mas temprana al cierre mas tarde
      const ab = hs.filter(x => x.abierto);
      if (ab.length) {
        const ext = (x) => { const d = K.aMin(x.desde); let h = K.aMin(x.hasta); if (h <= d) h += 1440; return [d, h]; };
        const d0 = Math.min(...ab.map(x => ext(x)[0])), h0 = Math.max(...ab.map(x => ext(x)[1]));
        desde = K.deMin(d0); hasta = h0 === 1440 ? '24:00' : K.deMin(h0);
      }
    }
    if (Array.isArray(b.cerrados)) await pool.query('UPDATE canch_config SET cerrados = $1 WHERE id = 1', [JSON.stringify(limpiarCerrados(b.cerrados))]);
    if (b.jugadores !== undefined) await pool.query('UPDATE canch_config SET jugadores = $1 WHERE id = 1', [Math.min(22, Math.max(1, parseInt(b.jugadores) || 4))]);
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
    const vals = [nombre, String(b.detalle || '').trim().slice(0, 80) || null, Math.max(0, K.num(b.precio)), b.online !== false, parseInt(b.orden) || 0, JSON.stringify(K.limpiarFranjas(b.franjas))];
    if (parseInt(b.id)) await pool.query('UPDATE canch_canchas SET nombre=$1, detalle=$2, precio=$3, online=$4, orden=$5, franjas=$6 WHERE id=$7', [...vals, parseInt(b.id)]);
    else await pool.query('INSERT INTO canch_canchas (nombre, detalle, precio, online, orden, franjas) VALUES ($1,$2,$3,$4,$5,$6)', vals);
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

// Dias cerrados: solo de hoy en adelante (lo viejo no hace falta), sin repetir y en orden
function limpiarCerrados(lista) {
  const hoy = K.isoDia(K.ahoraAR()), vistos = new Set();
  return (Array.isArray(lista) ? lista : []).filter(x => x && K.fechaOk(x.fecha) && x.fecha >= hoy && !vistos.has(x.fecha) && vistos.add(x.fecha))
    .map(x => ({ fecha: x.fecha, motivo: String(x.motivo || '').trim().slice(0, 60) || 'Cerrado' })).sort((a, b) => a.fecha < b.fecha ? -1 : 1).slice(0, 120);
}
// Cerrar o abrir un dia desde la agenda (feriado, torneo, lluvia…)
router.put('/cerrado', async (req, res) => {
  try {
    if (!esJefe(req)) return res.status(403).json({ error: 'Solo el dueño o la administración pueden cerrar días' });
    await K.asegurar();
    const b = req.body || {};
    if (!K.fechaOk(b.fecha)) return res.status(400).json({ error: 'Elegí el día' });
    const cfg = await K.leerConfig();
    let lista = (Array.isArray(cfg.cerrados) ? cfg.cerrados : []).filter(x => x && x.fecha !== b.fecha);
    if (b.cerrar) lista.push({ fecha: b.fecha, motivo: b.motivo });
    await pool.query('UPDATE canch_config SET cerrados = $1 WHERE id = 1', [JSON.stringify(limpiarCerrados(lista))]);
    res.json({ ok: true });
  } catch (e) { console.error('[canchas] cerrado:', e.message); res.status(500).json({ error: 'No se pudo guardar' }); }
});

// ---------- Agenda ----------
router.get('/agenda', async (req, res) => {
  try {
    await K.asegurar();
    const fecha = K.fechaOk(req.query.fecha) ? req.query.fecha : K.isoDia(K.ahoraAR());
    await K.vencerSenas().catch(() => {});
    const cfg = await K.leerConfig();
    const { desde, hasta } = K.rango(cfg, fecha);
    const hd = K.horarioDe(cfg, fecha);
    // Entra todo lo que toca el horario del dia (tambien lo que pasa la medianoche)
    const r = await pool.query(`${K.SELECT} WHERE r.inicio < $2::timestamp AND r.fin > $1::timestamp ORDER BY r.inicio`,
      [K.fechaHora(fecha, Math.min(desde, 0)), K.fechaHora(fecha, Math.max(hasta, 1440))]);
    const reservas = r.rows.map(K.fmt);
    await K.completarPrecios(reservas).catch(e => console.error('[canchas] precios:', e.message));
    // Cuanto pagaron y cuanto falta cobrar de cada turno (solo de los que ya tienen jugadores cargados)
    const ctas = await K.cuentas(reservas.filter(x => x.estado !== 'cancelado'), false);
    reservas.forEach(x => { const c = ctas.get(x.id); x.cuenta = c && c.total_jugadores ? { pagaron: c.pagaron, total: c.total_jugadores, pendiente: c.pendiente, consumos: c.consumos_pendientes } : null; });
    res.json({ fecha, desde, hasta, cerrado: hd.abierto ? null : hd.motivo, duracion: cfg.duracion, intervalo: cfg.intervalo, canchas: await K.listaCanchas(false), reservas });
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
    const precio = b.precio !== undefined && b.precio !== '' && b.precio !== null ? Math.max(0, K.num(b.precio)) : K.precioDe(cancha, String(b.inicio).slice(0, 10), K.aMin(String(b.inicio).slice(11, 16)));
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
    // Cambiar cuanto dura (ej: le venden 2 h en vez de 1 h 30): solo si la cancha esta libre en ese rato
    if (b.duracion !== undefined) {
      const dur = parseInt(b.duracion);
      if (!(dur >= 30 && dur <= 300 && dur % 15 === 0)) return res.status(400).json({ error: 'Duración no válida' });
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock(424242, $1)', [r.cancha_id]);
        const choca = (await client.query(`SELECT nombre, to_char(inicio, 'HH24:MI') AS h FROM canch_reservas WHERE cancha_id = $1 AND id <> $2 AND estado NOT IN ${K.LIBERAN} AND inicio < $3::timestamp + make_interval(mins => $4) AND fin > $3 LIMIT 1`, [r.cancha_id, id, r.inicio, dur])).rows[0];
        if (choca) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'No entra: a las ' + choca.h + ' está la reserva de ' + choca.nombre }); }
        await client.query('UPDATE canch_reservas SET fin = inicio + make_interval(mins => $1) WHERE id = $2', [dur, id]);
        await client.query('COMMIT');
      } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
    }
    // La seña llegó (transferencia, efectivo…): queda confirmada y ya no vence
    if (b.sena_pagada === true) await pool.query(`UPDATE canch_reservas SET sena_estado = 'pagada', vence_en = NULL, visto = TRUE WHERE id = $1 AND sena IS NOT NULL`, [id]);
    if (b.nota !== undefined) await pool.query('UPDATE canch_reservas SET nota = $1 WHERE id = $2', [String(b.nota || '').trim().slice(0, 300) || null, id]);
    if (b.precio !== undefined) await pool.query('UPDATE canch_reservas SET precio = $1 WHERE id = $2', [Math.max(0, K.num(b.precio)), id]);
    res.json(K.fmt((await pool.query(`${K.SELECT} WHERE r.id = $1`, [id])).rows[0]));
  } catch (e) { console.error('[canchas] cambiar reserva:', e.message); res.status(500).json({ error: 'No se pudo cambiar la reserva' }); }
});

// ---------- Cuenta del turno: jugadores, lo que consumió cada uno y quién pagó ----------
async function cuentaDe(id) {
  const r = (await pool.query(`${K.SELECT} WHERE r.id = $1`, [id])).rows[0];
  if (!r) return null;
  const x = K.fmt(r);
  await K.completarPrecios([x]).catch(() => {});
  // Los turnos cobrados enteros antes de que existieran las cuentas por jugador no arman jugadores
  return { reserva: x, ...(await K.cuentas([x], x.estado !== 'cancelado' && !x.venta_id)).get(x.id) };
}
router.get('/reservas/:id/cuenta', async (req, res) => {
  try {
    await K.asegurar();
    const c = await cuentaDe(parseInt(req.params.id));
    if (!c) return res.status(404).json({ error: 'No se encontró la reserva' });
    res.json(c);
  } catch (e) { console.error('[canchas] cuenta:', e.message); res.status(500).json({ error: 'No se pudo cargar la cuenta del turno' }); }
});
// Sumar o sacar un jugador (no uno que ya pagó). Lo que consumió el que sale queda "sin asignar"
router.post('/reservas/:id/jugadores', async (req, res) => {
  try {
    await K.asegurar();
    const id = parseInt(req.params.id);
    const n = (await pool.query('SELECT COALESCE(MAX(numero), 0) + 1 AS n, COUNT(*) AS c FROM canch_jugadores WHERE reserva_id = $1', [id])).rows[0];
    if (parseInt(n.c) >= 22) return res.status(400).json({ error: 'Ya hay demasiados jugadores' });
    await pool.query('INSERT INTO canch_jugadores (reserva_id, numero) VALUES ($1, $2)', [id, n.n]);
    res.json(await cuentaDe(id));
  } catch (e) { res.status(500).json({ error: 'No se pudo sumar el jugador' }); }
});
router.delete('/jugadores/:id', async (req, res) => {
  try {
    await K.asegurar();
    const j = (await pool.query('SELECT * FROM canch_jugadores WHERE id = $1', [parseInt(req.params.id)])).rows[0];
    if (!j) return res.status(404).json({ error: 'No se encontró el jugador' });
    if (j.pagado) return res.status(400).json({ error: 'Ese jugador ya pagó: no se puede sacar' });
    const quedan = (await pool.query('SELECT COUNT(*) AS c FROM canch_jugadores WHERE reserva_id = $1', [j.reserva_id])).rows[0].c;
    if (parseInt(quedan) <= 1) return res.status(400).json({ error: 'Tiene que quedar al menos un jugador' });
    await pool.query('UPDATE canch_consumos SET jugador_id = NULL WHERE jugador_id = $1', [j.id]);
    await pool.query('DELETE FROM canch_jugadores WHERE id = $1', [j.id]);
    res.json(await cuentaDe(j.reserva_id));
  } catch (e) { res.status(500).json({ error: 'No se pudo sacar el jugador' }); }
});
router.put('/jugadores/:id', async (req, res) => {
  try {
    await K.asegurar();
    const b = req.body || {};
    const j = (await pool.query('UPDATE canch_jugadores SET nombre = $1, cliente_id = $2 WHERE id = $3 RETURNING reserva_id',
      [String(b.nombre || '').trim().slice(0, 80) || null, parseInt(b.cliente_id) || null, parseInt(req.params.id)])).rows[0];
    if (!j) return res.status(404).json({ error: 'No se encontró el jugador' });
    res.json(await cuentaDe(j.reserva_id));
  } catch (e) { res.status(500).json({ error: 'No se pudo guardar el nombre' }); }
});
// Lo que se llevan del buffet/kiosco (una coca, una cerveza…): al precio del producto. El stock sale al cobrarlo
router.post('/reservas/:id/consumos', async (req, res) => {
  try {
    await K.asegurar();
    const id = parseInt(req.params.id), b = req.body || {};
    const prod = (await pool.query('SELECT id, nombre, precio FROM productos WHERE id = $1', [parseInt(b.producto_id)])).rows[0];
    if (!prod) return res.status(400).json({ error: 'Elegí un producto' });
    const jug = parseInt(b.jugador_id) || null;
    // A uno que ya pagó la cancha se le pueden sumar cosas: queda debiendo solo eso
    if (jug && !(await pool.query('SELECT 1 FROM canch_jugadores WHERE id = $1 AND reserva_id = $2', [jug, id])).rows.length) return res.status(400).json({ error: 'No se encontró el jugador' });
    const cant = Math.min(99, Math.max(1, parseInt(b.cantidad) || 1));
    // Si ya tiene ese mismo producto sin pagar, se suma a la misma línea
    const ya = (await pool.query('SELECT id FROM canch_consumos WHERE reserva_id = $1 AND producto_id = $2 AND jugador_id IS NOT DISTINCT FROM $3 AND NOT pagado AND div_grupo IS NULL AND precio = $4 LIMIT 1', [id, prod.id, jug, prod.precio])).rows[0];
    if (ya) await pool.query('UPDATE canch_consumos SET cantidad = cantidad + $1 WHERE id = $2', [cant, ya.id]);
    else await pool.query('INSERT INTO canch_consumos (reserva_id, jugador_id, producto_id, nombre, cantidad, precio, creado_por) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [id, jug, prod.id, prod.nombre, cant, K.num(prod.precio), await nombreUsuario(req)]);
    res.json(await cuentaDe(id));
  } catch (e) { console.error('[canchas] consumo:', e.message); res.status(500).json({ error: 'No se pudo agregar' }); }
});
router.put('/consumos/:id', async (req, res) => {
  try {
    await K.asegurar();
    const c = (await pool.query('SELECT * FROM canch_consumos WHERE id = $1', [parseInt(req.params.id)])).rows[0];
    if (!c) return res.status(404).json({ error: 'No se encontró' });
    if (c.pagado) return res.status(400).json({ error: 'Eso ya está cobrado' });
    const b = req.body || {};
    if (b.jugador_id !== undefined) await pool.query('UPDATE canch_consumos SET jugador_id = $1 WHERE id = $2', [parseInt(b.jugador_id) || null, c.id]);
    if (b.cantidad !== undefined) {
      const n = parseInt(b.cantidad) || 0;
      if (n <= 0) await pool.query('DELETE FROM canch_consumos WHERE id = $1', [c.id]);
      else await pool.query('UPDATE canch_consumos SET cantidad = $1 WHERE id = $2', [Math.min(99, n), c.id]);
    }
    res.json(await cuentaDe(c.reserva_id));
  } catch (e) { res.status(500).json({ error: 'No se pudo cambiar' }); }
});
// Dividir un consumo entre varios jugadores: queda una linea por jugador con su parte.
// La primera lleva el producto (asi el stock baja una sola vez); las otras son solo la plata.
router.put('/consumos/:id/dividir', async (req, res) => {
  const client = await pool.connect();
  try {
    await K.asegurar();
    const c = (await client.query('SELECT * FROM canch_consumos WHERE id = $1', [parseInt(req.params.id)])).rows[0];
    if (!c) return res.status(404).json({ error: 'No se encontró' });
    if (c.pagado) return res.status(400).json({ error: 'Eso ya está cobrado' });
    if (c.div_grupo) return res.status(400).json({ error: 'Ya está dividido: primero juntalo' });
    const validos = (await client.query('SELECT id FROM canch_jugadores WHERE reserva_id = $1', [c.reserva_id])).rows.map(x => x.id);
    const ids = [...new Set((req.body && req.body.jugadores || []).map(Number))].filter(x => validos.includes(x));
    if (ids.length < 2) return res.status(400).json({ error: 'Elegí al menos 2 jugadores' });
    const total = Math.round(K.num(c.precio) * c.cantidad * 100), n = ids.length, cada = Math.floor(total / n / 100) * 100;
    const grupo = 'D' + c.id, nombre = (c.cantidad > 1 ? c.cantidad + '× ' : '') + c.nombre + ' · entre ' + n;
    await client.query('BEGIN');
    for (let k = 0; k < n; k++) {
      const parte = (k === 0 ? total - cada * (n - 1) : cada) / 100;
      if (k === 0) await client.query('UPDATE canch_consumos SET jugador_id = $1, precio = $2, cantidad = $3, nombre = $4, div_grupo = $5, div_n = $6 WHERE id = $7',
        [ids[0], Math.round(parte / c.cantidad * 100) / 100, c.cantidad, nombre, grupo, n, c.id]);
      else await client.query('INSERT INTO canch_consumos (reserva_id, jugador_id, producto_id, nombre, cantidad, precio, creado_por, div_grupo, div_n) VALUES ($1,$2,NULL,$3,1,$4,$5,$6,$7)',
        [c.reserva_id, ids[k], nombre, parte, c.creado_por, grupo, n]);
    }
    // El nombre original sin el "entre N" (para poder juntarlo despues)
    await client.query("UPDATE canch_consumos SET nombre = $1 WHERE id = $2", [nombre, c.id]);
    await client.query('COMMIT');
    res.json(await cuentaDe(c.reserva_id));
  } catch (e) { await client.query('ROLLBACK').catch(() => {}); console.error('[canchas] dividir:', e.message); res.status(500).json({ error: 'No se pudo dividir' }); }
  finally { client.release(); }
});
// Deshacer la division (si nadie pago su parte todavia)
router.put('/consumos/:id/juntar', async (req, res) => {
  try {
    await K.asegurar();
    const c = (await pool.query('SELECT * FROM canch_consumos WHERE id = $1', [parseInt(req.params.id)])).rows[0];
    if (!c || !c.div_grupo) return res.status(404).json({ error: 'No se encontró' });
    const todas = (await pool.query('SELECT * FROM canch_consumos WHERE div_grupo = $1 AND reserva_id = $2 ORDER BY id', [c.div_grupo, c.reserva_id])).rows;
    if (todas.some(x => x.pagado)) return res.status(400).json({ error: 'Alguien ya pagó su parte: no se puede juntar' });
    const prim = todas[0], total = todas.reduce((t, x) => t + K.num(x.precio) * x.cantidad, 0);
    const nombre = String(prim.nombre).replace(/ · entre \d+$/, '').replace(/^\d+× /, '');
    await pool.query('DELETE FROM canch_consumos WHERE div_grupo = $1 AND id <> $2', [c.div_grupo, prim.id]);
    await pool.query('UPDATE canch_consumos SET nombre = $1, precio = $2, div_grupo = NULL, div_n = NULL WHERE id = $3', [nombre, Math.round(total / prim.cantidad * 100) / 100, prim.id]);
    res.json(await cuentaDe(c.reserva_id));
  } catch (e) { console.error('[canchas] juntar:', e.message); res.status(500).json({ error: 'No se pudo juntar' }); }
});

// Lo llama el Punto de Venta al cobrar: quedan pagados esos jugadores (con su parte de la cancha) y esos consumos
router.put('/cobrado', async (req, res) => {
  try {
    await K.asegurar();
    const b = req.body || {}, venta = parseInt(b.venta_id) || null;
    const jugs = (Array.isArray(b.jugadores) ? b.jugadores : []).map(j => ({ id: parseInt(j.id), importe: Math.max(0, K.num(j.importe)) })).filter(j => j.id > 0);
    const cons = (Array.isArray(b.consumos) ? b.consumos : []).map(Number).filter(x => x > 0);
    for (const j of jugs) await pool.query('UPDATE canch_jugadores SET pagado = TRUE, importe = $1, venta_id = $2, pagado_en = NOW() WHERE id = $3 AND NOT pagado', [j.importe, venta, j.id]);
    if (cons.length) await pool.query('UPDATE canch_consumos SET pagado = TRUE, venta_id = $1 WHERE id = ANY($2) AND NOT pagado', [venta, cons]);
    // Si en el turno ya no falta cobrar nada: queda cobrado (y "llegaron")
    const rid = parseInt(b.reserva_id);
    if (rid) {
      const c = await cuentaDe(rid);
      if (c && c.pendiente <= 0 && c.jugadores.every(j => j.pagado)) await pool.query(`UPDATE canch_reservas SET venta_id = COALESCE(venta_id, $1), visto = TRUE, estado = CASE WHEN estado IN ('reservado','confirmado') THEN 'presente' ELSE estado END WHERE id = $2`, [venta, rid]);
    }
    res.json({ ok: true });
  } catch (e) { console.error('[canchas] cobrado:', e.message); res.status(500).json({ error: 'No se pudo marcar como cobrado' }); }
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

// ---------- Recordatorios por WhatsApp ----------
const MSJ_RECORDATORIO = 'Hola {nombre}! Te recordamos tu turno de {deporte} el {dia} a las {hora} en {cancha} de {negocio}. ¡Te esperamos! Si no podés venir, avisanos así liberamos la cancha.';
const DEPORTE_TXT = { padel: 'pádel', futbol: 'fútbol', tenis: 'tenis', otro: 'cancha' };
const DIAS = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
const nombreNegocio = async () => (((await pool.query('SELECT nombre_negocio FROM configuracion_negocio LIMIT 1').catch(() => ({ rows: [] }))).rows[0] || {}).nombre_negocio || 'el complejo');
const diaTxt = (inicio) => { const d = new Date(String(inicio).slice(0, 10) + 'T12:00:00'); return DIAS[d.getDay()] + ' ' + d.getDate() + '/' + (d.getMonth() + 1); };

// Configuración de los mensajes (sin el token)
router.get('/mensajes', async (req, res) => {
  try {
    const c = await K.leerConfig();
    res.json({ modo_mensajes: c.modo_mensajes || 'toque', wa_conectado: !!(c.wa_token && c.wa_phone_id), wa_phone_id: c.wa_phone_id || '',
      wa_plantilla_recordatorio: c.wa_plantilla_recordatorio || '', wa_idioma: c.wa_idioma || 'es_AR', recordatorio_cuando: c.recordatorio_cuando || 'dia_antes',
      hora_recordatorio: c.hora_recordatorio || '10:00', recordatorio_horas: c.recordatorio_horas || 3, msj_recordatorio: c.msj_recordatorio || MSJ_RECORDATORIO,
      msj_defecto: MSJ_RECORDATORIO, deporte: DEPORTE_TXT[c.deporte] || 'pádel', negocio: await nombreNegocio(), servicio: mensajeria.estadoServicio(req.negocio) });
  } catch (e) { console.error('[canchas] mensajes:', e.message); res.status(500).json({ error: 'No se pudo leer la configuración de mensajes' }); }
});
router.put('/mensajes', async (req, res) => {
  try {
    if (!esJefe(req)) return res.status(403).json({ error: 'Solo el dueño o la administración pueden cambiar esto' });
    await K.asegurar();
    const b = req.body || {};
    const modo = ['automatico', 'lumiere'].includes(b.modo_mensajes) ? b.modo_mensajes : 'toque';
    if (modo === 'lumiere' && !mensajeria.servicioContratado(req.negocio)) return res.status(400).json({ error: 'Todavía no tenés contratado el servicio de WhatsApp automático de Lumiere' });
    const c = await K.leerConfig();
    const token = String(b.wa_token || '').trim() || c.wa_token || null;
    const phone = String(b.wa_phone_id || '').replace(/[^0-9]/g, '') || null;
    const plRec = String(b.wa_plantilla_recordatorio || '').trim().slice(0, 100) || null;
    if (modo === 'automatico' && (!token || !phone || !plRec)) return res.status(400).json({ error: 'Para usar tu propia cuenta completá el token, el ID del número y el nombre de la plantilla' });
    const msj = String(b.msj_recordatorio || '').trim().slice(0, 600);
    await pool.query(`UPDATE canch_config SET modo_mensajes=$1, wa_token=$2, wa_phone_id=$3, wa_plantilla_recordatorio=$4, wa_idioma=$5,
      recordatorio_cuando=$6, hora_recordatorio=$7, recordatorio_horas=$8, msj_recordatorio=$9 WHERE id = 1`,
      [modo, token, phone, plRec, String(b.wa_idioma || 'es_AR').trim().slice(0, 10) || 'es_AR', b.recordatorio_cuando === 'horas' ? 'horas' : 'dia_antes',
       /^\d{2}:\d{2}$/.test(String(b.hora_recordatorio || '')) ? b.hora_recordatorio : '10:00', Math.min(24, Math.max(1, parseInt(b.recordatorio_horas) || 3)),
       msj && msj !== MSJ_RECORDATORIO ? msj : null]);
    res.json({ ok: true });
  } catch (e) { console.error('[canchas] guardar mensajes:', e.message); res.status(500).json({ error: 'No se pudo guardar' }); }
});
router.post('/mensajes/probar', async (req, res) => {
  try {
    if (!esJefe(req)) return res.status(403).json({ error: 'Solo el dueño o la administración' });
    const c = await K.leerConfig();
    const k = mensajeria.cuenta(c, req.negocio);
    if (!k) return res.status(400).json({ error: 'Primero elegí y guardá el envío automático' });
    const r = await wa.enviarPlantilla({ ...k, telefono: req.body && req.body.telefono, parametros: ['Prueba', (DEPORTE_TXT[c.deporte] || 'pádel') + ' · Cancha 1', 'mañana', '18:00', await nombreNegocio()] });
    res.json({ ok: true, id: r.id });
  } catch (e) { res.status(400).json({ error: 'WhatsApp no aceptó el mensaje: ' + e.message }); }
});

// Turnos de un día (mañana por defecto) para mandar el recordatorio
router.get('/recordatorios', async (req, res) => {
  try {
    await K.asegurar();
    const fecha = K.fechaOk(req.query.fecha) ? req.query.fecha : K.sumarDias(K.isoDia(K.ahoraAR()), 1);
    const r = await pool.query(`${K.SELECT} WHERE r.inicio >= $1::date AND r.inicio < $1::date + 1 AND r.estado IN ('reservado','confirmado') ORDER BY r.inicio, c.orden`, [fecha]);
    res.json({ fecha, reservas: r.rows.map(K.fmt) });
  } catch (e) { console.error('[canchas] recordatorios:', e.message); res.status(500).json({ error: 'No se pudieron cargar los recordatorios' }); }
});
router.put('/reservas/:id/recordatorio', async (req, res) => {
  try {
    await K.asegurar();
    await pool.query('UPDATE canch_reservas SET recordatorio_en = NOW(), recordatorio_error = NULL WHERE id = $1', [parseInt(req.params.id)]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: 'No se pudo marcar' }); }
});

// Envío automático (lo llama jobs/consultorioMensajes.js dentro del cajón de cada negocio).
// 'dia_antes': desde la hora elegida, a los turnos de mañana. 'horas': a los turnos que empiezan dentro de
// las próximas N horas (si se reservaron antes de eso: al que reserva para dentro de una hora no se le recuerda).
async function enviarAutomaticos(negocio) {
  const c = await K.leerConfig();
  const k = mensajeria.cuenta(c, negocio);
  if (!k) return { omitido: true };
  const ahora = K.ahoraAR();
  const hoy = K.isoDia(ahora);
  const ahoraTxt = hoy + ' ' + String(ahora.getHours()).padStart(2, '0') + ':' + String(ahora.getMinutes()).padStart(2, '0') + ':00';
  let filtro, params;
  if (c.recordatorio_cuando === 'horas') {
    const horas = Math.min(24, Math.max(1, c.recordatorio_horas || 3));
    filtro = `r.inicio > $1::timestamp AND r.inicio <= $1::timestamp + ($2 || ' hours')::interval AND r.creado_en < r.inicio - ($2 || ' hours')::interval`;
    params = [ahoraTxt, String(horas)];
  } else {
    const hhmm = ahoraTxt.slice(11, 16);
    if (hhmm < (c.hora_recordatorio || '10:00')) return { temprano: true };
    filtro = `r.inicio >= $1::date + 1 AND r.inicio < $1::date + 2`;
    params = [hoy];
  }
  const lista = (await pool.query(`${K.SELECT} WHERE ${filtro} AND r.estado IN ('reservado','confirmado') AND r.recordatorio_en IS NULL
    AND r.recordatorio_intentos < 3 AND COALESCE(r.telefono, '') <> '' ORDER BY r.inicio LIMIT 200`, params)).rows.map(K.fmt);
  const neg = await nombreNegocio();
  const deporte = DEPORTE_TXT[c.deporte] || 'pádel';
  let enviados = 0, fallidos = 0;
  for (const t of lista) {
    // Se marca el intento antes de mandar: si hubiera dos servidores, no se manda dos veces
    const marca = await pool.query('UPDATE canch_reservas SET recordatorio_intentos = recordatorio_intentos + 1 WHERE id = $1 AND recordatorio_en IS NULL RETURNING id', [t.id]);
    if (!marca.rows.length) continue;
    try {
      await wa.enviarPlantilla({ ...k, telefono: t.telefono,
        parametros: [String(t.nombre || '').split(' ')[0], deporte + ' · ' + (t.cancha_nombre || 'la cancha'), diaTxt(t.inicio), t.inicio.slice(11, 16), neg] });
      await pool.query('UPDATE canch_reservas SET recordatorio_en = NOW(), recordatorio_auto = TRUE, recordatorio_error = NULL WHERE id = $1', [t.id]);
      enviados++;
    } catch (e) {
      await pool.query('UPDATE canch_reservas SET recordatorio_error = $1 WHERE id = $2', [String(e.message).slice(0, 300), t.id]);
      fallidos++;
    }
  }
  return { enviados, fallidos };
}

module.exports = router;
module.exports.enviarAutomaticos = enviarAutomaticos;
