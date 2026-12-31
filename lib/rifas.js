// Rifas de la tienda online: la clienta elige sus numeros, los paga (Mercado Pago o transferencia)
// y el sistema hace el sorteo entre los numeros PAGADOS.
//
// Cada compra es un pedido de la tienda con tipo = 'rifa' (sin productos ni stock). Un numero
// esta ocupado mientras su pedido no este cancelado: si el pago vence o se cancela, el numero
// vuelve a quedar libre solo. El sorteo lo hace el servidor con azar criptografico y deja un acta
// (que numeros participaron, cual salio, cuando y quien lo hizo) que se ve en la pagina de la rifa.
const crypto = require('crypto');
const pool = require('../config/database');
const { porNegocio } = require('./contexto');

const listo = porNegocio(false);
async function asegurar(db = pool) {
  if (listo.get()) return;
  await db.query(`CREATE TABLE IF NOT EXISTS tienda_rifas (
    id SERIAL PRIMARY KEY,
    titulo TEXT NOT NULL,
    texto TEXT,
    producto_id INTEGER,
    premio TEXT,
    precio_numero NUMERIC(12,2) NOT NULL,
    cantidad INTEGER NOT NULL,
    max_por_clienta INTEGER NOT NULL DEFAULT 3,
    sorteo_en TIMESTAMPTZ,
    estado TEXT NOT NULL DEFAULT 'borrador',
    ganador_numero INTEGER,
    ganador_pedido_id INTEGER,
    participantes JSONB,
    sorteado_en TIMESTAMPTZ,
    sorteado_por TEXT,
    creado_en TIMESTAMPTZ DEFAULT NOW()
  )`);
  await db.query(`CREATE TABLE IF NOT EXISTS tienda_rifa_numeros (
    rifa_id INTEGER NOT NULL,
    numero INTEGER NOT NULL,
    pedido_id INTEGER NOT NULL,
    creado_en TIMESTAMPTZ DEFAULT NOW(),
    PRIMARY KEY (rifa_id, numero)
  )`);
  await db.query('CREATE INDEX IF NOT EXISTS tienda_rifa_numeros_pedido_idx ON tienda_rifa_numeros (pedido_id)');
  await db.query('ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS rifa_id INTEGER');
  // Por defecto los numeros se pagan solo por transferencia; Mercado Pago se habilita en la rifa si se quiere
  await db.query('ALTER TABLE tienda_rifas ADD COLUMN IF NOT EXISTS acepta_mp BOOLEAN DEFAULT FALSE');
  // Minutos que tiene la clienta para transferir antes de que sus numeros se liberen
  await db.query('ALTER TABLE tienda_rifas ADD COLUMN IF NOT EXISTS minutos_pago INTEGER DEFAULT 1440');
  await db.query('ALTER TABLE tienda_rifas ALTER COLUMN minutos_pago SET DEFAULT 1440');
  // Una sola vez: los 10 minutos de prueba fueron poco, se vuelve a 24 horas y las compras sin pagar recuperan ese plazo
  await db.query('ALTER TABLE tienda_rifas ADD COLUMN IF NOT EXISTS plazo_24 BOOLEAN DEFAULT FALSE');
  await db.query('ALTER TABLE tienda_rifas ALTER COLUMN plazo_24 SET DEFAULT TRUE');
  const ajustadas = (await db.query(`UPDATE tienda_rifas SET minutos_pago = CASE WHEN minutos_pago = 10 THEN 1440 ELSE minutos_pago END, plazo_24 = TRUE WHERE NOT plazo_24 RETURNING id`)).rows.map(x => x.id);
  if (ajustadas.length) await db.query(`UPDATE tienda_pedidos SET vence_en = GREATEST(vence_en, creado_en + INTERVAL '24 hours') WHERE tipo = 'rifa' AND estado = 'pendiente_pago' AND NOT pagado AND rifa_id = ANY($1)`, [ajustadas]);
  listo.set(true);
}

// Libera los numeros de pedidos cancelados (pago vencido o cancelado a mano)
async function liberar(db, rifaId) {
  await db.query(`DELETE FROM tienda_rifa_numeros n USING tienda_pedidos p
    WHERE n.rifa_id = $1 AND p.id = n.pedido_id AND p.estado = 'cancelado'`, [rifaId]);
}

// La rifa que se muestra en la tienda: la activa o, si no hay, la ultima sorteada de los ultimos 15 dias
async function rifaVisible(db = pool) {
  await asegurar(db);
  return (await db.query(`SELECT * FROM tienda_rifas WHERE estado IN ('activa', 'cerrada')
      OR (estado = 'sorteada' AND sorteado_en > NOW() - INTERVAL '15 days')
    ORDER BY (estado = 'activa') DESC, (estado = 'cerrada') DESC, id DESC LIMIT 1`)).rows[0] || null;
}

const num = (v) => Number(v) || 0;
const minutosPago = (r) => Math.min(2880, Math.max(5, parseInt(r && r.minutos_pago) || 1440));
// Numeros de la compra, leidos de la nota "Rifa: números 7, 23" (la nota puede tener fechas despues)
const numerosDeNota = (nota) => ((String(nota || '').match(/Rifa: números ([\d, ]+)/) || [])[1] || '').split(',').map(x => parseInt(x)).filter(n => n > 0);
const telDigitos = (t) => String(t || '').replace(/[^0-9]/g, '').slice(-10);
// "Valentina Rodríguez" -> "Valentina R." (en la pagina publica no se muestra el nombre completo)
const nombreCorto = (n) => { const p = String(n || '').trim().split(/\s+/).filter(Boolean); return p.length ? p[0] + (p[1] ? ' ' + p[1][0].toUpperCase() + '.' : '') : 'Clienta'; };

// Lo que ve cualquiera en la tienda (sin datos de las clientas)
async function publica(r, db = pool) {
  if (!r) return null;
  await liberar(db, r.id);
  const ocupados = (await db.query(`SELECT n.numero, p.pagado FROM tienda_rifa_numeros n JOIN tienda_pedidos p ON p.id = n.pedido_id WHERE n.rifa_id = $1 ORDER BY n.numero`, [r.id])).rows;
  let ganador = null;
  if (r.estado === 'sorteada' && r.ganador_pedido_id) {
    const g = (await db.query('SELECT nombre FROM tienda_pedidos WHERE id = $1', [r.ganador_pedido_id])).rows[0];
    ganador = { numero: r.ganador_numero, nombre: nombreCorto(g && g.nombre) };
  }
  let foto = null, producto = null;
  if (r.producto_id) {
    const p = (await db.query('SELECT id, nombre, marca, precio FROM productos WHERE id = $1', [r.producto_id]).catch(() => ({ rows: [] }))).rows[0];
    if (p) { producto = { id: p.id, nombre: p.nombre, marca: p.marca, precio: num(p.precio) }; foto = p.id; }
  }
  return {
    id: r.id, titulo: r.titulo, texto: r.texto || null, premio: r.premio || (producto ? producto.nombre : null), producto, foto,
    precio: num(r.precio_numero), acepta_mp: r.acepta_mp === true, minutos_pago: minutosPago(r), cantidad: r.cantidad, max_por_clienta: r.max_por_clienta, sorteo_en: r.sorteo_en, estado: r.estado,
    ocupados: ocupados.map(x => x.numero), vendidos: ocupados.length, pagados: ocupados.filter(x => x.pagado).length,
    ganador, sorteado_en: r.sorteado_en, participantes: r.estado === 'sorteada' ? r.participantes : null,
  };
}

// Reserva numeros para una compra. Se bloquea la rifa mientras tanto: dos clientas no pueden
// quedarse con el mismo numero aunque compren en el mismo segundo.
async function reservar(client, { rifaId, numeros, telefono, clienteId }) {
  const r = (await client.query('SELECT * FROM tienda_rifas WHERE id = $1 FOR UPDATE', [rifaId])).rows[0];
  if (!r || r.estado !== 'activa') throw Object.assign(new Error('La rifa no está a la venta en este momento'), { st: 400 });
  if (r.sorteo_en && new Date(r.sorteo_en) <= new Date()) throw Object.assign(new Error('La venta de números ya cerró'), { st: 400 });
  const lista = [...new Set((Array.isArray(numeros) ? numeros : []).map(n => parseInt(n)))];
  if (!lista.length) throw Object.assign(new Error('Elegí al menos un número'), { st: 400 });
  if (lista.some(n => !Number.isInteger(n) || n < 1 || n > r.cantidad)) throw Object.assign(new Error('Hay un número que no existe en esta rifa'), { st: 400 });
  await liberar(client, r.id);
  // Limite por clienta: se cuentan sus numeros (pagados o esperando pago) por WhatsApp o por su cuenta
  const tel = telDigitos(telefono);
  const yaTiene = (await client.query(`SELECT COUNT(*)::int AS n FROM tienda_rifa_numeros n JOIN tienda_pedidos p ON p.id = n.pedido_id
    WHERE n.rifa_id = $1 AND p.estado <> 'cancelado' AND ((length($2) >= 8 AND right(regexp_replace(COALESCE(p.telefono, ''), '[^0-9]', '', 'g'), 10) = $2) OR ($3::int IS NOT NULL AND p.cliente_id = $3))`,
    [r.id, tel, clienteId || null])).rows[0].n;
  if (r.max_por_clienta > 0 && yaTiene + lista.length > r.max_por_clienta) {
    const quedan = Math.max(r.max_por_clienta - yaTiene, 0);
    throw Object.assign(new Error(quedan ? `Cada clienta puede tener hasta ${r.max_por_clienta} números: te queda${quedan === 1 ? '' : 'n'} ${quedan}` : `Ya tenés los ${r.max_por_clienta} números que puede tener cada clienta`), { st: 400 });
  }
  const tomados = (await client.query('SELECT numero FROM tienda_rifa_numeros WHERE rifa_id = $1 AND numero = ANY($2)', [r.id, lista])).rows.map(x => x.numero);
  if (tomados.length) throw Object.assign(new Error((tomados.length === 1 ? 'El número ' + tomados[0] + ' ya lo compró otra persona' : 'Los números ' + tomados.join(', ') + ' ya los compraron') + ': elegí otro'), { st: 409, tomados });
  return { rifa: r, lista: lista.sort((a, b) => a - b), total: Math.round(num(r.precio_numero) * lista.length) };
}

// Cuando se confirma el pago, la compra de la rifa queda cerrada (no hay nada que preparar ni entregar)
async function alPagar(pedidoId, db = pool) {
  await db.query(`UPDATE tienda_pedidos SET estado = 'entregado', vence_en = NULL, actualizado_en = NOW()
    WHERE id = $1 AND tipo = 'rifa' AND pagado AND estado <> 'cancelado'`, [pedidoId]).catch(() => {});
}

// El sorteo: entre los numeros PAGADOS, con azar criptografico del servidor. Queda el acta.
async function sortear(rifaId, quien) {
  await asegurar();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = (await client.query('SELECT * FROM tienda_rifas WHERE id = $1 FOR UPDATE', [rifaId])).rows[0];
    if (!r) throw Object.assign(new Error('No se encontró la rifa'), { st: 404 });
    if (r.estado === 'sorteada') throw Object.assign(new Error('Esta rifa ya se sorteó'), { st: 400 });
    if (!['activa', 'cerrada'].includes(r.estado)) throw Object.assign(new Error('Primero activá la rifa'), { st: 400 });
    await liberar(client, r.id);
    const part = (await client.query(`SELECT n.numero, n.pedido_id FROM tienda_rifa_numeros n JOIN tienda_pedidos p ON p.id = n.pedido_id
      WHERE n.rifa_id = $1 AND p.pagado AND p.estado <> 'cancelado' ORDER BY n.numero`, [r.id])).rows;
    if (!part.length) throw Object.assign(new Error('Todavía no hay números pagados para sortear'), { st: 400 });
    const g = part[crypto.randomInt(part.length)];
    const u = (await client.query(`UPDATE tienda_rifas SET estado = 'sorteada', ganador_numero = $1, ganador_pedido_id = $2, participantes = $3,
      sorteado_en = NOW(), sorteado_por = $4 WHERE id = $5 RETURNING *`, [g.numero, g.pedido_id, JSON.stringify(part.map(x => x.numero)), quien || null, r.id])).rows[0];
    // Los pedidos que quedaron sin pagar se cancelan (esos numeros no participaron)
    await client.query(`UPDATE tienda_pedidos SET estado = 'cancelado', motivo = 'La rifa ya se sorteó y el pago no llegó', vence_en = NULL, actualizado_en = NOW()
      WHERE tipo = 'rifa' AND rifa_id = $1 AND NOT pagado AND estado <> 'cancelado'`, [r.id]);
    await client.query('COMMIT');
    return u;
  } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
}

module.exports = { minutosPago, numerosDeNota, asegurar, liberar, rifaVisible, publica, reservar, alPagar, sortear, nombreCorto, telDigitos };
