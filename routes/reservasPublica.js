const express = require('express');
const router = express.Router();
const pool = require('../config/database');
const negocios = require('../lib/negocios');
const { enNegocio } = require('../lib/contexto');
const tienda = require('../lib/tienda');
const K = require('../lib/canchas');

// Pagina publica de reservas de canchas (sin iniciar sesion): /api/reservas-publica/:slug/...
// El slug dice de que negocio es. Los turnos libres salen de la misma agenda de Lumiere,
// y cada reserva se revisa en el servidor (que la cancha siga libre) antes de guardarse.

// Limite simple por IP (que nadie llene la agenda de reservas falsas)
const intentos = new Map();
const demasiados = (ip) => {
  const ahora = Date.now();
  const lista = (intentos.get(ip) || []).filter(t => ahora - t < 60 * 60 * 1000);
  lista.push(ahora); intentos.set(ip, lista);
  return lista.length > 8;
};

router.use('/:slug', async (req, res, next) => {
  try {
    const neg = await tienda.negocioDeSlug(req.params.slug);
    if (!neg || negocios.resumen(neg).estado === 'suspendido') return res.status(404).json({ error: 'No encontramos este complejo' });
    enNegocio({ id: neg.id, schema: neg.schema }, async () => {
      try {
        const cfg = await K.leerConfig();
        if (!cfg.online) return res.status(404).json({ error: 'Las reservas online no están disponibles por ahora' });
        req.cfg = cfg;
        next();
      } catch (e) { console.error('[reservas publica]', e.message); res.status(500).json({ error: 'Las reservas no están disponibles en este momento' }); }
    });
  } catch (e) { res.status(500).json({ error: 'Las reservas no están disponibles en este momento' }); }
});

// Logo y portada de la pagina (se sirven como imagen, con version para el cache)
const version = (x) => require('crypto').createHash('md5').update(String(x)).digest('hex').slice(0, 10);
router.get('/:slug/imagen/:cual', (req, res) => {
  const m = /^data:(image\/(?:png|jpeg|webp));base64,(.+)$/.exec((['logo', 'portada'].includes(req.params.cual) && req.cfg[req.params.cual]) || '');
  if (!m) return res.status(404).end();
  res.set('Content-Type', m[1]).set('Cache-Control', 'public, max-age=604800, immutable').send(Buffer.from(m[2], 'base64'));
});

// Datos del complejo: nombre, logo, color, canchas y los dias que se pueden reservar
router.get('/:slug', async (req, res) => {
  try {
    const c = req.cfg;
    const neg = (await pool.query('SELECT nombre_negocio, logo_url FROM configuracion_negocio LIMIT 1').catch(() => ({ rows: [] }))).rows[0] || {};
    const loc = (await pool.query('SELECT nombre, direccion FROM locales WHERE COALESCE(activo, TRUE) ORDER BY id LIMIT 1').catch(() => ({ rows: [] }))).rows[0] || {};
    const hoy = K.isoDia(K.ahoraAR());
    res.json({
      titulo: c.titulo || neg.nombre_negocio || 'Reservá tu cancha', mensaje: c.mensaje || '', color: c.color || '#16a34a', acento: c.acento || '#ff6b35', deporte: c.deporte || 'padel',
      logo: c.logo ? ('imagen/logo?v=' + version(c.logo)) : neg.logo_url || null,
      portada: c.portada ? ('imagen/portada?v=' + version(c.portada)) : null,
      whatsapp: c.whatsapp || null, direccion: loc.direccion || null, duracion: c.duracion, cancelar_horas: c.cancelar_horas,
      sena: c.sena_modo !== 'no' ? { modo: c.sena_modo, tipo: c.sena_tipo, valor: c.sena_valor, minutos: c.sena_minutos } : null,
      dias: Array.from({ length: c.dias_adelante }, (_, i) => K.sumarDias(hoy, i)),
      cerrados: Array.from({ length: c.dias_adelante }, (_, i) => K.sumarDias(hoy, i)).filter(f => !K.horarioDe(c, f).abierto),
      canchas: (await K.listaCanchas(true)).map(x => ({ id: x.id, nombre: x.nombre, detalle: x.detalle, precio: x.precio })),
    });
  } catch (e) { console.error('[reservas publica] datos:', e.message); res.status(500).json({ error: 'No se pudo cargar' }); }
});

router.get('/:slug/turnos', async (req, res) => {
  try {
    const hoy = K.isoDia(K.ahoraAR()), fecha = K.fechaOk(req.query.fecha) ? req.query.fecha : hoy;
    if (fecha < hoy || fecha > K.sumarDias(hoy, req.cfg.dias_adelante - 1)) return res.json({ duracion: req.cfg.duracion, canchas: [] });
    res.set('Cache-Control', 'no-store').json(await K.disponibilidad(fecha, true));
  } catch (e) { console.error('[reservas publica] turnos:', e.message); res.status(500).json({ error: 'No se pudieron cargar los horarios' }); }
});

router.post('/:slug/reservar', async (req, res) => {
  try {
    if (demasiados(req.ip)) return res.status(429).json({ error: 'Hiciste muchas reservas seguidas. Escribinos por WhatsApp y te ayudamos.' });
    const b = req.body || {}, c = req.cfg;
    const nombre = String(b.nombre || '').trim().replace(/\s+/g, ' ').slice(0, 80);
    const tel = String(b.telefono || '').replace(/[^\d+]/g, '').slice(0, 20);
    if (nombre.length < 2) return res.status(400).json({ error: 'Escribí tu nombre' });
    if (tel.replace(/\D/g, '').length < 8) return res.status(400).json({ error: 'Escribí tu celular (con código de área)' });
    const cancha = (await K.listaCanchas(true)).find(x => x.id === parseInt(b.cancha_id));
    if (!cancha) return res.status(400).json({ error: 'Elegí una cancha' });
    // El turno tiene que ser uno de los que se ofrecen ese dia (y seguir libre)
    const fecha = String(b.inicio || '').slice(0, 10);
    if (!K.fechaOk(fecha)) return res.status(400).json({ error: 'Elegí el día y el horario' });
    const disp = await K.disponibilidad(fecha, true);
    const t = ((disp.canchas.find(x => x.id === cancha.id) || {}).turnos || []).find(x => x.inicio === String(b.inicio).slice(0, 16));
    if (!t) return res.status(400).json({ error: 'Ese horario ya no está disponible' });
    if (!t.libre) return res.status(409).json({ error: '¡Uh! Alguien acaba de reservar ese horario. Elegí otro.', ocupado: true });
    // Seña: si el complejo la pide, la reserva queda apartada unos minutos mientras se paga
    const precio = t.precio !== undefined ? t.precio : cancha.precio;
    const sena = K.senaDe(c, precio);
    const r = await K.crear({ cancha_id: cancha.id, inicio: t.inicio.replace('T', ' ') + ':00', duracion: disp.duracion, nombre, telefono: tel, precio, origen: 'online', creado_por: 'Reserva online',
      sena, sena_medio: c.sena_modo, vence_min: c.sena_minutos });
    if (r.error) return res.status(409).json({ error: '¡Uh! Alguien acaba de reservar ese horario. Elegí otro.', ocupado: true });
    let link = null;
    if (sena > 0 && c.sena_modo === 'mp') {
      try {
        const { ayudaMP } = require('./mercadopago');
        await ayudaMP.asegurar();
        const tok = await ayudaMP.token();
        const origen = String(b.volver_a || '').startsWith('http') ? String(b.volver_a).split('?')[0].split('#')[0] : null;
        const volver = origen ? origen + '?reservas=' + encodeURIComponent(req.params.slug) + '&r=' + r.codigo : null;
        const pref = await ayudaMP.mp(tok, 'POST', '/checkout/preferences', {
          items: [{ id: 'cancha-' + r.codigo, title: 'Seña ' + cancha.nombre + ' · ' + fecha.split('-').reverse().slice(0, 2).join('/') + ' ' + t.hora + ' h', description: 'Seña de la reserva ' + r.codigo, category_id: 'others', quantity: 1, unit_price: sena, currency_id: 'ARS' }],
          external_reference: 'cancha-' + r.codigo, payer: { name: nombre },
          ...(volver ? { back_urls: { success: volver, pending: volver, failure: volver }, auto_return: 'approved' } : {}),
          expires: true, expiration_date_to: new Date(Date.now() + c.sena_minutos * 60000).toISOString().replace('Z', '-00:00'),
        });
        link = pref.init_point;
        await pool.query('UPDATE canch_reservas SET sena_link = $1 WHERE id = $2', [link, r.id]);
      } catch (e) {
        console.error('[reservas publica] mp:', e.message);
        await pool.query(`UPDATE canch_reservas SET estado = 'cancelado', sena_estado = 'vencida', nota = 'No se pudo abrir el pago de la seña' WHERE id = $1`, [r.id]).catch(() => {});
        return res.status(502).json({ error: 'No se pudo abrir el pago con Mercado Pago. Probá de nuevo en un ratito.' });
      }
    }
    res.status(201).json({ codigo: r.codigo, link_pago: link });
  } catch (e) { console.error('[reservas publica] reservar:', e.message); res.status(500).json({ error: 'No se pudo hacer la reserva. Probá de nuevo.' }); }
});

const publica = (r, c) => ({ codigo: r.codigo, cancha: r.cancha_nombre, inicio: r.inicio, fin: r.fin, nombre: r.nombre, precio: r.precio, estado: r.estado,
  sena: r.sena, sena_estado: r.sena_estado, sena_medio: r.sena_medio, vence_en: r.sena_estado === 'pendiente' ? r.vence_en : null,
  link_pago: r.sena_estado === 'pendiente' && r.sena_medio === 'mp' ? r.sena_link : null,
  transferencia: r.sena_estado === 'pendiente' && r.sena_medio === 'transferencia' ? c.transferencia_datos : null,
  se_puede_cancelar: !['cancelado', 'ausente', 'presente'].includes(r.estado) && (new Date(r.inicio + ':00-03:00').getTime() - Date.now()) > (c.cancelar_horas || 0) * 3600 * 1000 });

router.get('/:slug/reserva/:codigo', async (req, res) => {
  try {
    await K.vencerSenas().catch(() => {});
    const cod = String(req.params.codigo).toUpperCase().slice(0, 12);
    let r = (await pool.query(`${K.SELECT} WHERE r.codigo = $1`, [cod])).rows[0];
    if (!r) return res.status(404).json({ error: 'No encontramos esa reserva' });
    if (r.sena_estado === 'pendiente' && r.sena_medio === 'mp') { await K.revisarSenaMP(r); r = (await pool.query(`${K.SELECT} WHERE r.codigo = $1`, [cod])).rows[0]; }
    res.json(publica(K.fmt(r), req.cfg));
  } catch (e) { res.status(500).json({ error: 'No se pudo leer la reserva' }); }
});

router.post('/:slug/reserva/:codigo/cancelar', async (req, res) => {
  try {
    const r = (await pool.query(`${K.SELECT} WHERE r.codigo = $1`, [String(req.params.codigo).toUpperCase().slice(0, 12)])).rows[0];
    if (!r) return res.status(404).json({ error: 'No encontramos esa reserva' });
    const x = publica(K.fmt(r), req.cfg);
    if (!x.se_puede_cancelar) return res.status(400).json({ error: req.cfg.cancelar_horas ? 'Se puede cancelar online hasta ' + req.cfg.cancelar_horas + ' h antes. Escribinos por WhatsApp.' : 'Esta reserva ya no se puede cancelar online' });
    await pool.query(`UPDATE canch_reservas SET estado = 'cancelado', visto = FALSE, nota = TRIM(COALESCE(nota, '') || ' Canceló online.') WHERE id = $1`, [r.id]);
    res.json({ ...x, estado: 'cancelado', se_puede_cancelar: false });
  } catch (e) { res.status(500).json({ error: 'No se pudo cancelar' }); }
});

module.exports = router;
