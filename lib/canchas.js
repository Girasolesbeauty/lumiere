const pool = require('../config/database');
const { porNegocio } = require('./contexto');

// Canchas (complejo de pádel, fútbol, tenis…): agenda de turnos por cancha y página pública de
// reservas (?reservas=<nombre>). Las dos usan la misma tabla, así lo que se reserva online aparece
// al instante en la agenda de Lumiere y lo que se carga en la agenda deja de estar libre online.
// Las horas se guardan "tal cual" en hora de Argentina (sin zona), como en el Consultorio.
// Estados: reservado -> confirmado -> presente (llegaron); o ausente / cancelado.

const listo = porNegocio(false);
async function asegurar() {
  if (listo.get()) return;
  await pool.query(`CREATE TABLE IF NOT EXISTS canch_config (
    id INT PRIMARY KEY DEFAULT 1,
    hora_desde TEXT NOT NULL DEFAULT '08:00',
    hora_hasta TEXT NOT NULL DEFAULT '24:00',
    duracion INT NOT NULL DEFAULT 90,
    intervalo INT NOT NULL DEFAULT 30,
    online BOOLEAN NOT NULL DEFAULT FALSE,
    titulo TEXT,
    mensaje TEXT,
    whatsapp TEXT,
    color TEXT,
    dias_adelante INT NOT NULL DEFAULT 14,
    cancelar_horas INT NOT NULL DEFAULT 6)`);
  await pool.query('INSERT INTO canch_config (id) VALUES (1) ON CONFLICT (id) DO NOTHING');
  await pool.query(`CREATE TABLE IF NOT EXISTS canch_canchas (
    id SERIAL PRIMARY KEY,
    nombre TEXT NOT NULL,
    detalle TEXT,
    precio NUMERIC(14,2) NOT NULL DEFAULT 0,
    online BOOLEAN NOT NULL DEFAULT TRUE,
    activa BOOLEAN NOT NULL DEFAULT TRUE,
    orden INT NOT NULL DEFAULT 0)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS canch_reservas (
    id SERIAL PRIMARY KEY,
    cancha_id INT NOT NULL,
    inicio TIMESTAMP NOT NULL,
    fin TIMESTAMP NOT NULL,
    cliente_id INT,
    nombre TEXT NOT NULL,
    telefono TEXT,
    precio NUMERIC(14,2),
    estado TEXT NOT NULL DEFAULT 'reservado',
    origen TEXT NOT NULL DEFAULT 'local',
    codigo TEXT UNIQUE,
    grupo TEXT,
    nota TEXT,
    venta_id INT,
    visto BOOLEAN NOT NULL DEFAULT TRUE,
    creado_por TEXT,
    creado_en TIMESTAMP NOT NULL DEFAULT NOW())`);
  await pool.query('CREATE INDEX IF NOT EXISTS canch_reservas_inicio_idx ON canch_reservas (inicio)');
  // Seña (opcional, la decide el dueño): 'no', 'mp' (Mercado Pago, se confirma sola) o 'transferencia' (la confirma el complejo)
  for (const col of ["sena_modo TEXT NOT NULL DEFAULT 'no'", "sena_tipo TEXT NOT NULL DEFAULT 'pct'", 'sena_valor NUMERIC(14,2) NOT NULL DEFAULT 50',
    'sena_minutos INT NOT NULL DEFAULT 30', 'transferencia_datos TEXT',
    // Apariencia de la pagina de reservas: logo y foto de portada (imagen chica en base64), color de acento y deporte
    'logo TEXT', 'portada TEXT', 'acento TEXT', "deporte TEXT NOT NULL DEFAULT 'padel'"]) await pool.query('ALTER TABLE canch_config ADD COLUMN IF NOT EXISTS ' + col);
  // En la reserva: cuanto es la seña, si esta pendiente o pagada, y hasta cuando se espera el pago
  for (const col of ['sena NUMERIC(14,2)', 'sena_estado TEXT', 'sena_medio TEXT', 'sena_ref TEXT', 'sena_link TEXT', 'vence_en TIMESTAMPTZ'])
    await pool.query('ALTER TABLE canch_reservas ADD COLUMN IF NOT EXISTS ' + col);
  // Cuenta del turno, como en el kiosco del complejo: cada jugador paga su parte de la cancha y lo que consumió
  await pool.query("ALTER TABLE canch_config ADD COLUMN IF NOT EXISTS jugadores INT NOT NULL DEFAULT 4");
  // Horario de cada dia de la semana (0 = domingo) y dias cerrados (feriados, etc.)
  await pool.query('ALTER TABLE canch_config ADD COLUMN IF NOT EXISTS horarios JSONB');
  // Por defecto los turnos van uno atrás del otro (17:00, 18:30, 20:00…), no cada 30 min. Se pasa una sola vez
  await pool.query('ALTER TABLE canch_config ADD COLUMN IF NOT EXISTS seguidos_ok BOOLEAN NOT NULL DEFAULT FALSE');
  await pool.query('UPDATE canch_config SET intervalo = duracion, seguidos_ok = TRUE WHERE NOT seguidos_ok');
  await pool.query("ALTER TABLE canch_config ADD COLUMN IF NOT EXISTS cerrados JSONB NOT NULL DEFAULT '[]'");
  // Recordatorios por WhatsApp: con un toque, automáticos con la cuenta propia o con el servicio de Lumiere (lib/mensajeria.js).
  // Cuándo: el día anterior desde una hora ('dia_antes') o unas horas antes del turno ('horas')
  for (const col of ["modo_mensajes TEXT NOT NULL DEFAULT 'toque'", 'wa_token TEXT', 'wa_phone_id TEXT', 'wa_plantilla_recordatorio TEXT',
    "wa_idioma TEXT NOT NULL DEFAULT 'es_AR'", "recordatorio_cuando TEXT NOT NULL DEFAULT 'dia_antes'", "hora_recordatorio TEXT NOT NULL DEFAULT '10:00'",
    'recordatorio_horas INT NOT NULL DEFAULT 3', 'msj_recordatorio TEXT']) await pool.query('ALTER TABLE canch_config ADD COLUMN IF NOT EXISTS ' + col);
  for (const col of ['recordatorio_en TIMESTAMP', 'recordatorio_auto BOOLEAN NOT NULL DEFAULT FALSE', 'recordatorio_error TEXT', 'recordatorio_intentos INT NOT NULL DEFAULT 0'])
    await pool.query('ALTER TABLE canch_reservas ADD COLUMN IF NOT EXISTS ' + col);
  // Precios por horario de cada cancha: [{ desde, hasta, dias: [0..6], precio }]. Fuera de las franjas, el precio de la cancha
  await pool.query("ALTER TABLE canch_canchas ADD COLUMN IF NOT EXISTS franjas JSONB NOT NULL DEFAULT '[]'");
  await pool.query(`CREATE TABLE IF NOT EXISTS canch_jugadores (
    id SERIAL PRIMARY KEY,
    reserva_id INT NOT NULL,
    numero INT NOT NULL DEFAULT 1,
    nombre TEXT,
    cliente_id INT,
    pagado BOOLEAN NOT NULL DEFAULT FALSE,
    importe NUMERIC(14,2),
    venta_id INT,
    pagado_en TIMESTAMP)`);
  await pool.query('CREATE INDEX IF NOT EXISTS canch_jugadores_reserva_idx ON canch_jugadores (reserva_id)');
  await pool.query(`CREATE TABLE IF NOT EXISTS canch_consumos (
    id SERIAL PRIMARY KEY,
    reserva_id INT NOT NULL,
    jugador_id INT,
    producto_id INT,
    nombre TEXT NOT NULL,
    cantidad INT NOT NULL DEFAULT 1,
    precio NUMERIC(14,2) NOT NULL DEFAULT 0,
    pagado BOOLEAN NOT NULL DEFAULT FALSE,
    venta_id INT,
    creado_por TEXT,
    creado_en TIMESTAMP NOT NULL DEFAULT NOW())`);
  await pool.query('CREATE INDEX IF NOT EXISTS canch_consumos_reserva_idx ON canch_consumos (reserva_id)');
  // Consumo compartido (una cerveza entre 4, pelotitas entre 2): se parte en una linea por jugador
  await pool.query('ALTER TABLE canch_consumos ADD COLUMN IF NOT EXISTS div_grupo TEXT');
  await pool.query('ALTER TABLE canch_consumos ADD COLUMN IF NOT EXISTS div_n INT');
  listo.set(true);
}

// Cuenta de uno o varios turnos: lo que paga cada jugador (su parte de la cancha + lo que consumió).
// La parte de la cancha es lo que falta (precio - seña pagada - lo que ya pagaron otros) repartido
// entre los que todavía no pagaron. Si el turno no tiene jugadores, se crean (los de la configuracion).
async function cuentas(reservas, crear) {
  if (!reservas.length) return new Map();
  const ids = reservas.map(r => r.id);
  if (crear) {
    const cfg = await leerConfig();
    const n = Math.min(22, Math.max(1, cfg.jugadores || 4));
    const sin = (await pool.query('SELECT r.id, r.nombre FROM canch_reservas r WHERE r.id = ANY($1) AND NOT EXISTS (SELECT 1 FROM canch_jugadores j WHERE j.reserva_id = r.id)', [ids])).rows;
    for (const r of sin) for (let k = 1; k <= n; k++) await pool.query('INSERT INTO canch_jugadores (reserva_id, numero, nombre) VALUES ($1, $2, $3)', [r.id, k, k === 1 ? r.nombre : null]);
  }
  const jug = (await pool.query('SELECT * FROM canch_jugadores WHERE reserva_id = ANY($1) ORDER BY numero, id', [ids])).rows;
  const con = (await pool.query('SELECT * FROM canch_consumos WHERE reserva_id = ANY($1) ORDER BY creado_en, id', [ids])).rows.map(c => ({ ...c, precio: num(c.precio) }));
  const out = new Map();
  for (const r of reservas) {
    const js = jug.filter(j => j.reserva_id === r.id), cs = con.filter(c => c.reserva_id === r.id);
    const sena = r.sena_estado === 'pagada' ? num(r.sena) : 0;
    const pagadoCancha = js.filter(j => j.pagado).reduce((t, j) => t + num(j.importe), 0);
    const debenJ = js.filter(j => !j.pagado);
    const resta = Math.max(0, Math.round(num(r.precio) - sena - pagadoCancha));
    const cada = debenJ.length ? Math.floor(resta / debenJ.length) : 0;
    const jugadores = js.map(j => {
      const mios = cs.filter(c => c.jugador_id === j.id);
      const parte = j.pagado ? num(j.importe) : cada + (debenJ[0] && debenJ[0].id === j.id ? resta - cada * debenJ.length : 0);
      const consumo = mios.filter(c => !c.pagado).reduce((t, c) => t + c.precio * c.cantidad, 0);
      return { id: j.id, numero: j.numero, nombre: j.nombre || 'Jugador ' + j.numero, cliente_id: j.cliente_id, pagado: j.pagado, venta_id: j.venta_id,
        parte, consumos: mios, debe: j.pagado ? consumo : parte + consumo };
    });
    const sinAsignar = cs.filter(c => !c.jugador_id || !js.some(j => j.id === c.jugador_id));
    const pendiente = jugadores.reduce((t, j) => t + j.debe, 0) + sinAsignar.filter(c => !c.pagado).reduce((t, c) => t + c.precio * c.cantidad, 0);
    out.set(r.id, { jugadores, sin_asignar: sinAsignar, sena_pagada: sena, pendiente,
      pagaron: jugadores.filter(j => j.pagado).length, total_jugadores: jugadores.length,
      consumos_pendientes: cs.filter(c => !c.pagado).length });
  }
  return out;
}

const ESTADOS = ['reservado', 'confirmado', 'presente', 'ausente', 'cancelado'];
const LIBERAN = "('cancelado','ausente')"; // turnos que no ocupan la cancha
const num = (x) => parseFloat(x) || 0;
const hhmm = (s, def) => /^([01]\d|2[0-4]):[0-5]\d$/.test(String(s || '')) ? String(s) : def;
const aMin = (s) => { const [h, m] = String(s).split(':').map(Number); return h * 60 + m; };
const deMin = (m) => String(Math.floor(m / 60) % 24).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
const fechaOk = (f) => /^\d{4}-\d{2}-\d{2}$/.test(String(f || ''));
const ahoraAR = () => new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Argentina/Buenos_Aires' }));
const isoDia = (d) => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
const sumarDias = (f, n) => { const d = new Date(f + 'T12:00:00'); d.setDate(d.getDate() + n); return isoDia(d); };
// "2026-12-05" + 1290 minutos -> "2026-12-05 21:30:00" (pasada la medianoche sigue al dia siguiente)
const fechaHora = (f, min) => sumarDias(f, Math.floor(min / 1440)) + ' ' + deMin(min % 1440) + ':00';

async function leerConfig() {
  await asegurar();
  const c = (await pool.query('SELECT * FROM canch_config WHERE id = 1')).rows[0];
  return { ...c, dias_adelante: Math.min(60, Math.max(1, c.dias_adelante || 14)), sena_valor: num(c.sena_valor), sena_minutos: Math.min(1440, Math.max(5, c.sena_minutos || 30)) };
}
async function listaCanchas(soloOnline) {
  await asegurar();
  const r = await pool.query(`SELECT * FROM canch_canchas WHERE activa ${soloOnline ? 'AND online' : ''} ORDER BY orden, id`);
  return r.rows.map(x => ({ ...x, precio: num(x.precio) }));
}

// Horario del dia en minutos. Si "hasta" es igual o menor que "desde" (ej. 09:00 a 01:00), cierra al dia siguiente.
function rango(cfg, fecha) {
  if (fecha) { const h = horarioDe(cfg, fecha); if (h.abierto) return { desde: h.desde, hasta: h.hasta }; }
  const d = aMin(hhmm(cfg.hora_desde, '08:00'));
  let h = aMin(hhmm(cfg.hora_hasta, '24:00'));
  if (h <= d) h += 1440;
  return { desde: d, hasta: h };
}
const diaSemana = (fecha) => new Date(fecha + 'T12:00:00Z').getUTCDay();
// Los 7 dias (0 = domingo). Si nunca se cargaron, todos con el horario general
function horariosDe(cfg) {
  const h = Array.isArray(cfg.horarios) && cfg.horarios.length === 7 ? cfg.horarios : null;
  return Array.from({ length: 7 }, (_, i) => {
    const x = (h && h[i]) || {};
    return { abierto: h ? x.abierto !== false : true, desde: hhmm(x.desde, hhmm(cfg.hora_desde, '08:00')), hasta: hhmm(x.hasta, hhmm(cfg.hora_hasta, '24:00')) };
  });
}
// ¿Abre ese dia y en que horario? (los dias cerrados mandan sobre el horario de la semana)
function horarioDe(cfg, fecha) {
  const cerrado = (Array.isArray(cfg.cerrados) ? cfg.cerrados : []).find(x => x && x.fecha === fecha);
  if (cerrado) return { abierto: false, motivo: cerrado.motivo || 'Cerrado' };
  const x = horariosDe(cfg)[diaSemana(fecha)];
  if (!x.abierto) return { abierto: false, motivo: 'Ese día no abrimos' };
  const d = aMin(x.desde); let h = aMin(x.hasta); if (h <= d) h += 1440;
  return { abierto: true, desde: d, hasta: h };
}
// Precio de un turno: la franja de la cancha que toca ese dia y esa hora de inicio; si no, el precio de la cancha
function precioDe(cancha, fecha, minuto) {
  const dia = diaSemana(fecha), m = ((minuto % 1440) + 1440) % 1440;
  const f = (Array.isArray(cancha.franjas) ? cancha.franjas : []).find(x => {
    if (!x || !(num(x.precio) > 0) || (Array.isArray(x.dias) && x.dias.length && !x.dias.includes(dia))) return false;
    const d = aMin(hhmm(x.desde, '00:00')), h = aMin(hhmm(x.hasta, '24:00'));
    return h > d ? m >= d && m < h : (m >= d || m < h);
  });
  return f ? num(f.precio) : num(cancha.precio);
}
// Precio de un turno segun la cancha, el horario y cuanto dura (2 h vale proporcional al turno normal, redondeado a $100)
function precioTurno(cancha, cfg, inicio, fin) {
  const fecha = String(inicio).slice(0, 10), m0 = aMin(String(inicio).slice(11, 16));
  let dur = aMin(String(fin).slice(11, 16)) - m0; if (String(fin).slice(0, 10) > fecha) dur += 1440;
  const base = precioDe(cancha, fecha, m0), normal = Math.max(30, cfg.duracion || 90);
  return dur > 0 && dur !== normal ? Math.round(base * dur / normal / 100) * 100 : base;
}
// Reservas que quedaron sin precio (se hicieron antes de cargar los precios): toman el de la cancha
async function completarPrecios(reservas) {
  const sin = reservas.filter(r => !(num(r.precio) > 0) && !r.venta_id && r.estado !== 'cancelado');
  if (!sin.length) return;
  const cfg = await leerConfig(), canchas = await listaCanchas(false);
  for (const r of sin) {
    const c = canchas.find(x => x.id === r.cancha_id); if (!c) continue;
    const p = precioTurno(c, cfg, r.inicio, r.fin);
    if (p > 0) { await pool.query('UPDATE canch_reservas SET precio = $1 WHERE id = $2 AND COALESCE(precio, 0) = 0', [p, r.id]); r.precio = p; }
  }
}
function limpiarFranjas(lista) {
  return (Array.isArray(lista) ? lista : []).slice(0, 12).map(x => ({
    desde: hhmm(x && x.desde, '08:00'), hasta: hhmm(x && x.hasta, '24:00'),
    dias: (Array.isArray(x && x.dias) ? x.dias : []).map(Number).filter(d => d >= 0 && d <= 6).filter((d, i, a) => a.indexOf(d) === i).sort(),
    precio: Math.max(0, num(x && x.precio)),
  })).filter(x => x.precio > 0);
}

// Cuanto es la seña de un turno (0 = sin seña)
function senaDe(cfg, precio) {
  if (!cfg || !['mp', 'transferencia'].includes(cfg.sena_modo) || !(num(precio) > 0) || !(num(cfg.sena_valor) > 0)) return 0;
  return Math.min(num(precio), Math.round(cfg.sena_tipo === 'monto' ? num(cfg.sena_valor) : num(precio) * Math.min(100, num(cfg.sena_valor)) / 100));
}

// Busca el pago de la seña en Mercado Pago (por la referencia de la reserva) y la confirma si entro
async function revisarSenaMP(r) {
  if (!r || r.sena_estado !== 'pendiente' || r.sena_medio !== 'mp') return r;
  try {
    const { ayudaMP } = require('../routes/mercadopago'); // aca adentro: evita la referencia circular
    await ayudaMP.asegurar();
    const tok = await ayudaMP.token();
    if (!tok) return r;
    const x = await ayudaMP.mp(tok, 'GET', '/v1/payments/search?sort=date_created&criteria=desc&external_reference=' + encodeURIComponent('cancha-' + r.codigo));
    const ok = ((x && x.results) || []).find(p => p.status === 'approved' && Math.abs(num(p.transaction_amount) - num(r.sena)) < 0.01);
    if (!ok) return r;
    // Si se habia cancelado por no pagar a tiempo pero pago igual: vuelve, salvo que alguien ya haya tomado la cancha
    const choca = r.estado === 'cancelado' && (await pool.query(`SELECT 1 FROM canch_reservas WHERE cancha_id = $1 AND id <> $2 AND estado NOT IN ${LIBERAN} AND inicio < $4 AND fin > $3 LIMIT 1`, [r.cancha_id, r.id, r.inicio, r.fin])).rows.length;
    const u = await pool.query(`UPDATE canch_reservas SET sena_estado = 'pagada', sena_ref = $1, vence_en = NULL, visto = FALSE,
      estado = CASE WHEN estado = 'cancelado' AND NOT $3 THEN 'reservado' ELSE estado END,
      nota = CASE WHEN estado = 'cancelado' AND $3 THEN TRIM(COALESCE(nota, '') || ' Pagó la seña tarde y la cancha ya estaba tomada: devolvele la seña.') ELSE nota END
      WHERE id = $2 RETURNING *`, [String(ok.id), r.id, !!choca]);
    return u.rows[0] || r;
  } catch (e) { return r; } // sin respuesta de Mercado Pago: se vuelve a preguntar despues
}

// Reservas con seña sin pagar a tiempo: se cancelan y la cancha queda libre (antes se confirma con Mercado Pago)
async function vencerSenas() {
  await asegurar();
  const r = await pool.query(`SELECT * FROM canch_reservas WHERE sena_estado = 'pendiente' AND vence_en IS NOT NULL AND vence_en < NOW() AND estado <> 'cancelado' LIMIT 30`);
  for (const x of r.rows) {
    try {
      if (x.sena_medio === 'mp' && (await revisarSenaMP(x)).sena_estado === 'pagada') continue;
      await pool.query(`UPDATE canch_reservas SET estado = 'cancelado', sena_estado = 'vencida', nota = TRIM(COALESCE(nota, '') || ' Se canceló sola: no pagó la seña a tiempo.') WHERE id = $1 AND sena_estado = 'pendiente'`, [x.id]);
    } catch (e) { console.error('[canchas] vencer seña:', e.message); }
  }
}

// Turnos libres de un dia para cada cancha: empiezan cada "intervalo" minutos y duran "duracion"
async function disponibilidad(fecha, soloOnline) {
  await vencerSenas().catch(() => {});
  const cfg = await leerConfig();
  const canchas = await listaCanchas(soloOnline);
  const dur = Math.max(30, cfg.duracion || 90), paso = Math.max(15, cfg.intervalo || 30);
  const hd = horarioDe(cfg, fecha);
  if (!hd.abierto) return { duracion: dur, cerrado: hd.motivo, canchas: canchas.map(c => ({ id: c.id, nombre: c.nombre, detalle: c.detalle, precio: c.precio, turnos: [] })) };
  const { desde, hasta } = hd;
  const ocup = (await pool.query(`SELECT cancha_id, to_char(inicio, 'YYYY-MM-DD HH24:MI:SS') AS i, to_char(fin, 'YYYY-MM-DD HH24:MI:SS') AS f FROM canch_reservas
    WHERE estado NOT IN ${LIBERAN} AND inicio < $2::timestamp AND fin > $1::timestamp`, [fechaHora(fecha, desde), fechaHora(fecha, hasta)])).rows;
  const ahora = ahoraAR(), ahoraTxt = isoDia(ahora) + ' ' + String(ahora.getHours()).padStart(2, '0') + ':' + String(ahora.getMinutes()).padStart(2, '0') + ':00';
  return {
    duracion: dur, canchas: canchas.map(c => {
      const mias = ocup.filter(o => o.cancha_id === c.id);
      const turnos = [];
      for (let m = desde; m + dur <= hasta; m += paso) {
        const i = fechaHora(fecha, m), f = fechaHora(fecha, m + dur);
        if (i <= ahoraTxt) continue;
        turnos.push({ hora: deMin(m % 1440), inicio: i.slice(0, 16).replace(' ', 'T'), libre: !mias.some(o => o.i < f && o.f > i), precio: precioDe(c, fecha, m) });
      }
      return { id: c.id, nombre: c.nombre, detalle: c.detalle, precio: c.precio, turnos };
    }),
  };
}

const codigoNuevo = () => Array.from({ length: 6 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[Math.floor(Math.random() * 32)]).join('');

// Guarda una reserva sin pisar otra de la misma cancha (bloqueo por cancha mientras se revisa).
// d: { cancha_id, inicio 'YYYY-MM-DD HH:MI:SS', duracion, nombre, telefono, cliente_id, precio, nota, origen, creado_por, grupo }
async function crear(d) {
  await asegurar();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(424242, $1)', [d.cancha_id]);
    const fin = (await client.query(`SELECT to_char($1::timestamp + ($2 || ' minutes')::interval, 'YYYY-MM-DD HH24:MI:SS') AS f`, [d.inicio, String(d.duracion)])).rows[0].f;
    const choca = (await client.query(`SELECT nombre, to_char(inicio, 'HH24:MI') AS h FROM canch_reservas WHERE cancha_id = $1 AND estado NOT IN ${LIBERAN}
      AND inicio < $3::timestamp AND fin > $2::timestamp LIMIT 1`, [d.cancha_id, d.inicio, fin])).rows[0];
    if (choca) { await client.query('ROLLBACK'); return { error: 'Ese horario ya está ocupado (' + choca.h + ' · ' + choca.nombre + ')', choca: true }; }
    let codigo = codigoNuevo();
    for (let k = 0; k < 5 && (await client.query('SELECT 1 FROM canch_reservas WHERE codigo = $1', [codigo])).rows.length; k++) codigo = codigoNuevo();
    const r = await client.query(`INSERT INTO canch_reservas (cancha_id, inicio, fin, cliente_id, nombre, telefono, precio, nota, origen, codigo, grupo, visto, creado_por, sena, sena_estado, sena_medio, vence_en)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16, CASE WHEN $17::int > 0 THEN NOW() + ($17 || ' minutes')::interval END) RETURNING id`,
      [d.cancha_id, d.inicio, fin, d.cliente_id || null, d.nombre, d.telefono || null, d.precio, d.nota || null, d.origen || 'local', codigo, d.grupo || null, d.origen !== 'online', d.creado_por || null,
        d.sena > 0 ? d.sena : null, d.sena > 0 ? 'pendiente' : null, d.sena > 0 ? d.sena_medio : null, d.sena > 0 ? String(d.vence_min || 0) : '0']);
    await client.query('COMMIT');
    return { id: r.rows[0].id, codigo };
  } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; }
  finally { client.release(); }
}

const SELECT = `SELECT r.*, to_char(r.inicio, 'YYYY-MM-DD HH24:MI') AS inicio_txt, to_char(r.fin, 'YYYY-MM-DD HH24:MI') AS fin_txt, c.nombre AS cancha_nombre
  FROM canch_reservas r LEFT JOIN canch_canchas c ON c.id = r.cancha_id`;
const fmt = (r) => { const { inicio_txt, fin_txt, ...x } = r; return { ...x, sena: x.sena === null || x.sena === undefined ? null : num(x.sena), precio: x.precio === null ? null : num(x.precio), inicio: String(inicio_txt).replace(' ', 'T'), fin: String(fin_txt).replace(' ', 'T') }; };

module.exports = { precioTurno, completarPrecios, horariosDe, horarioDe, precioDe, limpiarFranjas, diaSemana, cuentas, senaDe, revisarSenaMP, vencerSenas, asegurar, ESTADOS, LIBERAN, leerConfig, listaCanchas, disponibilidad, crear, rango, hhmm, aMin, deMin, fechaOk, fechaHora, ahoraAR, isoDia, sumarDias, num, SELECT, fmt };
