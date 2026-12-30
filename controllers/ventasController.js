const pool = require('../config/database');
const { quien } = require('../lib/quien');
const { IMPORTE_VI, SUBTOTAL_VI } = require('../lib/importeReal');
const { esVentaWeb } = require('../lib/tiendaWeb');
const cuponesLib = require('../lib/cupones');
const cc = require('../lib/cuentaCorriente');
const { recalcularNivel } = require('../lib/niveles');
const gcFactura = require('../lib/giftCardFactura');

// Si una venta del POS se cobro (total o parcialmente) en efectivo, suma ese ingreso
// automaticamente a la Caja (movimientos_caja_efectivo), para no tener que cargarlo a mano.
const acreditarEfectivoEnCaja = async (client, { pagos, medio_pago_id, medio_pago_nombre, monto, local_id, usuario_id, concepto }) => {
  const tramos = (Array.isArray(pagos) && pagos.length > 0)
    ? pagos.map(p => ({ medio_pago_id: p.medio_pago_id || null, medio_pago_nombre: p.medio_pago_nombre || null, importe: parseFloat(p.importe) || 0 }))
    : [{ medio_pago_id: medio_pago_id || null, medio_pago_nombre: medio_pago_nombre || null, importe: parseFloat(monto) || 0 }];

  let totalEfectivo = 0;
  for (const t of tramos) {
    if (t.importe <= 0) continue;
    let esEfectivo = false;
    if (t.medio_pago_id) {
      const mp = await client.query('SELECT tipo, nombre FROM medios_pago WHERE id = $1', [t.medio_pago_id]);
      if (mp.rows.length > 0) esEfectivo = mp.rows[0].tipo === 'efectivo' || /efectivo/i.test(mp.rows[0].nombre || '');
    }
    if (!esEfectivo && t.medio_pago_nombre) esEfectivo = /efectivo/i.test(t.medio_pago_nombre);
    if (esEfectivo) totalEfectivo += t.importe;
  }

  if (totalEfectivo > 0) {
    await client.query(
      `INSERT INTO movimientos_caja_efectivo (tipo, importe, concepto, destino_origen, local_id, usuario_id)
       VALUES ('ingreso', $1, $2, 'venta_presencial', $3, $4)`,
      [totalEfectivo, concepto, local_id || 1, usuario_id || null]
    );
  }
};

// Pagos de señas y preventas: cada medio con el que se pago (la seña y despues el saldo) queda en
// venta_pagos con su etapa ('sena' o 'saldo'). Asi una seña puede pagarse con varios medios y
// Finanzas reparte bien cada peso por medio de pago cuando la preventa se entrega.
const { porNegocio } = require('../lib/contexto');
const etapaLista = porNegocio(false);
const asegurarEtapaPagos = async () => {
  if (etapaLista.get()) return;
  await pool.query('ALTER TABLE venta_pagos ADD COLUMN IF NOT EXISTS etapa TEXT');
  etapaLista.set(true);
};
// Limpia una lista de pagos [{medio_pago_id, medio_pago_nombre, importe}] (solo los que tienen importe)
const limpiarTramos = (lista) => (Array.isArray(lista) ? lista : [])
  .map(p => ({ medio_pago_id: parseInt(p.medio_pago_id) || null, medio_pago_nombre: p.medio_pago_nombre ? String(p.medio_pago_nombre).slice(0, 100) : null, importe: Math.round((parseFloat(p.importe) || 0) * 100) / 100 }))
  .filter(p => p.importe > 0);
// Completa el nombre de cada medio desde la tabla (por si no vino) y avisa si falta elegir alguno
const nombrarTramos = async (client, tramos) => {
  for (const t of tramos) {
    if (!t.medio_pago_id && !t.medio_pago_nombre) return 'Elegí el medio de pago en cada línea';
    if (t.medio_pago_id) {
      const m = await client.query('SELECT nombre, tipo FROM medios_pago WHERE id = $1', [t.medio_pago_id]);
      if (!m.rows.length) return 'Uno de los medios de pago no existe';
      if (m.rows[0].tipo === 'cuenta_corriente') return 'Las señas y preventas no se pueden pagar con cuenta corriente';
      t.medio_pago_nombre = m.rows[0].nombre;
    }
  }
  return null;
};
const guardarTramos = async (client, ventaId, tramos, etapa) => {
  for (const t of tramos) {
    await client.query('INSERT INTO venta_pagos (venta_id, medio_pago_id, medio_pago_nombre, importe, etapa) VALUES ($1, $2, $3, $4, $5)',
      [ventaId, t.medio_pago_id, t.medio_pago_nombre, t.importe, etapa]);
  }
};

const getAll = async (req, res) => {
  try {
    const { local_id, mes, anio, es_preventa } = req.query;
    // Las ventas de la tienda web figuran como "Tienda web" (no las hizo quien las cobro)
    const web = await esVentaWeb('v');
    let query = `
      SELECT v.*, c.nombre AS cliente_nombre, c.cuit_dni AS cliente_dni, c.telefono AS cliente_telefono, CASE WHEN ${web} THEN 'Tienda web' ELSE u.nombre END AS vendedora_nombre, ${web} AS tienda_web,
        COALESCE(SUM(vi.cantidad * COALESCE(p.costo, 0)), 0) AS costo_total,
        COALESCE(
          json_agg(
            json_build_object(
              'item_id', vi.id,
              'producto_id', vi.producto_id,
              'nombre', p.nombre,
              'cantidad', vi.cantidad,
              'precio_unitario', vi.precio_unitario,
              'categoria', p.categoria,
              'marca', p.marca,
              'costo', p.costo
            )
          ) FILTER (WHERE vi.id IS NOT NULL), '[]'
        ) AS items
      FROM ventas v
      LEFT JOIN clientes c ON v.cliente_id = c.id
      LEFT JOIN usuarios u ON v.usuario_id = u.id
      LEFT JOIN venta_items vi ON vi.venta_id = v.id
      LEFT JOIN productos p ON vi.producto_id = p.id
      WHERE 1=1
    `;
    const params = [];
    if (local_id) {
      params.push(local_id);
      query += ` AND v.local_id = $${params.length}`;
    }
    // El mes se cuenta con la hora de Argentina (la base guarda la hora del servidor): si no, lo
    // vendido la noche del último día del mes caía en el mes siguiente
    const HORA_AR = `((v.creado_en AT TIME ZONE current_setting('TimeZone')) AT TIME ZONE 'America/Argentina/Buenos_Aires')`;
    if (mes) {
      params.push(parseInt(mes));
      query += ` AND EXTRACT(MONTH FROM ${HORA_AR}) = $${params.length}`;
    }
    if (anio) {
      params.push(parseInt(anio));
      query += ` AND EXTRACT(YEAR FROM ${HORA_AR}) = $${params.length}`;
    }
    if (es_preventa === 'true') {
      // Con que medios pago la seña (y el saldo, si ya se entrego)
      try { await asegurarEtapaPagos(); } catch (e) { /* sin venta_pagos: sin detalle */ }
      const conDetalle = etapaLista.get();
      if (conDetalle) query = query.replace('AS items\n      FROM ventas v', `AS items,
        COALESCE((SELECT json_agg(json_build_object('medio_pago_id', vp.medio_pago_id, 'nombre', vp.medio_pago_nombre, 'importe', vp.importe, 'etapa', vp.etapa) ORDER BY vp.id)
          FROM venta_pagos vp WHERE vp.venta_id = v.id), '[]') AS pagos
      FROM ventas v`);
      query += ` AND v.es_preventa = TRUE`;
    } else if (es_preventa === 'false') {
      query += ` AND COALESCE(v.es_preventa, FALSE) = FALSE`;
    }
    query += ' GROUP BY v.id, c.nombre, c.cuit_dni, c.telefono, u.nombre ORDER BY v.creado_en DESC';
    const result = await pool.query(query, params);
    res.json(result.rows);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Error al obtener ventas' });
  }
};

const getById = async (req, res) => {
  try {
    const { id } = req.params;
    const venta = await pool.query(
      `SELECT v.*, c.nombre AS cliente_nombre
       FROM ventas v
       LEFT JOIN clientes c ON v.cliente_id = c.id
       WHERE v.id = $1`, [id]
    );
    if (venta.rows.length === 0) return res.status(404).json({ error: 'Venta no encontrada' });
    const items = await pool.query(
      `SELECT vi.*, p.nombre AS producto_nombre
       FROM venta_items vi
       JOIN productos p ON vi.producto_id = p.id
       WHERE vi.venta_id = $1`, [id]
    );
    res.json({ ...venta.rows[0], items: items.rows });
  } catch (error) {
    res.status(500).json({ error: 'Error al obtener venta' });
  }
};

const create = async (req, res) => {
  try { await cc.asegurar(); } catch (e) { console.error('[cuenta corriente] tabla:', e.message); }
  if (req.body && req.body.cupon_codigo) await cuponesLib.asegurar();
  try { await gcFactura.asegurar(); } catch (e) { console.error('[gift cards] columnas:', e.message); }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const {
      cliente_id, tipo_factura, items, descuento, canal, cupon_codigo, local_id,
      medio_pago_id, medio_pago_nombre, total_con_interes, es_preventa, nombre_preventa,
      inicio_venta, duracion_segundos, monto_gift_card, insumos_usados, pagos, referencia,
      justificaciones_stock, monto_sena, sena_referencia, sena_pagos } = req.body;
    let { sena_medio_pago_id, sena_medio_pago_nombre } = req.body;
    // Quien vende sale de la sesion: no se puede cargar una venta a nombre de otra persona
    const yo = await quien(req, client);
    const usuario_id = yo.id || req.body.usuario_id || null, usuario_nombre = yo.nombre || req.body.usuario_nombre || null;

    // Cada renglon tiene que tener una cantidad positiva y entera: una cantidad negativa
    // SUMARIA stock y restaria plata (se podria usar para tapar un faltante)
    for (const item of (Array.isArray(items) ? items : [])) {
      if (!item.producto_id) continue; // renglon libre (sin producto): no mueve stock
      const c = Number(item.cantidad);
      if (!Number.isInteger(c) || c <= 0 || c > 10000) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Revisá las cantidades: tienen que ser números enteros mayores a 0' }); }
      item.cantidad = c;
    }

    let subtotal = 0;
    for (const item of items) {
      subtotal += item.precio_unitario * item.cantidad;
    }

    // Si un producto ya esta en 0 (o esta venta lo dejaria en negativo), hace falta una
    // justificacion puntual para esa linea -- PERO si ademas no hay absolutamente nada
    // en camino (transito 0), no se permite vender de ninguna forma: no existe fisicamente
    // y no hay ninguna entrega prevista que lo vaya a cubrir. Si hay algo en transito, se
    // sigue permitiendo con justificacion (puede llegar en cualquier momento).
    const itemsJustificados = [];
    if (es_preventa !== true) {
      const justificaciones = justificaciones_stock || {};
      const faltantes = [];
      const sinStockNiTransito = [];
      for (const item of items) {
        if (!item.producto_id) continue;
        let stockActual, transitoActual, nombreItem;
        if (item.variante_id) {
          // Producto con variante (ej: Talle M): el stock real vive en la variante, no
          // en el producto general -- ahi puede estar en 0 aunque la variante si tenga.
          const varRes = await client.query(
            'SELECT id, valor, stock_rg, stock_ush FROM producto_variantes WHERE id = $1 FOR UPDATE',
            [item.variante_id]
          );
          if (varRes.rows.length === 0) continue;
          const variante = varRes.rows[0];
          const esUshV = local_id === 2 || local_id === '2';
          stockActual = esUshV ? (variante.stock_ush || 0) : (variante.stock_rg || 0);
          transitoActual = 0; // las variantes todavia no manejan transito por separado
          nombreItem = (item.producto_nombre || '') + ' - ' + variante.valor;
        } else {
          const prodRes = await client.query(
            'SELECT id, nombre, stock_rg, stock_ush, stock_transito_rg, stock_transito_ush FROM productos WHERE id = $1 FOR UPDATE',
            [item.producto_id]
          );
          if (prodRes.rows.length === 0) continue;
          const prod = prodRes.rows[0];
          const esUsh = local_id === 2 || local_id === '2';
          stockActual = esUsh ? (prod.stock_ush || 0) : (prod.stock_rg || 0);
          transitoActual = esUsh ? (prod.stock_transito_ush || 0) : (prod.stock_transito_rg || 0);
          nombreItem = prod.nombre;
        }
        const resultante = stockActual - item.cantidad;
        if (resultante < 0) {
          if (transitoActual <= 0) {
            sinStockNiTransito.push({ producto_id: item.producto_id, nombre: nombreItem, stock_disponible: stockActual, cantidad_pedida: item.cantidad });
            continue;
          }
          const motivo = (justificaciones[item.producto_id] || justificaciones[String(item.producto_id)] || '').trim();
          if (!motivo) {
            faltantes.push({ producto_id: item.producto_id, nombre: nombreItem, stock_disponible: stockActual, cantidad_pedida: item.cantidad });
          } else {
            itemsJustificados.push({ producto_id: item.producto_id, nombre: nombreItem, stock_disponible: stockActual, cantidad: item.cantidad, motivo });
          }
        }
      }
      if (sinStockNiTransito.length > 0) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'sin_stock_sin_transito', productos: sinStockNiTransito });
      }
      if (faltantes.length > 0) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'stock_insuficiente', productos: faltantes });
      }
    }

    let descuento_total = descuento || 0;
    let cuponId = null, cuponUsado = null;
    // Preventa (factura al confirmar entrega) o pagada 100% con gift card ya facturada:
    // no corresponde facturar ahora en ARCA.
    const totalGCInicial = parseFloat(monto_gift_card) || 0;

    // Halloween: varios códigos de la calabaza juntos (hasta el tope; solo efectivo o transferencia)
    let hwJunta = null;
    if (cupon_codigo && Array.isArray(req.body.cupones_hw) && req.body.cupones_hw.length) {
      hwJunta = await cuponesLib.juntarHw(client, [cupon_codigo, ...req.body.cupones_hw], { cliente_id }, await require('./cuponesController').topeHw(), true);
      if (hwJunta.error) { await client.query('ROLLBACK'); return res.status(400).json({ error: hwJunta.error }); }
      const ids = Array.isArray(pagos) && pagos.length ? pagos.map(p => p.medio_pago_id) : [medio_pago_id];
      if ((subtotal * (1 - hwJunta.pct / 100)) - (parseFloat(monto_gift_card) || 0) > 0.009 && !(await cuponesLib.soloEfectivoOTransf(client, ids))) {
        await client.query('ROLLBACK'); return res.status(400).json({ error: 'Para juntar códigos de Halloween se paga solo con efectivo o transferencia' });
      }
    }
    if (hwJunta) {
      const c = hwJunta.cupones[0];
      cuponUsado = c; cuponId = c.id;
      descuento_total = subtotal * (hwJunta.pct / 100);
      for (const x of hwJunta.cupones) await client.query('UPDATE cupones SET usos = COALESCE(usos, 0) + 1 WHERE id = $1', [x.id]);
    } else if (cupon_codigo) {
      const cupon = await client.query(
        'SELECT * FROM cupones WHERE codigo = $1 AND activo = TRUE', [cupon_codigo]
      );
      if (cupon.rows.length > 0) {
        const c = cupon.rows[0];
        // Cupon personal (lo gano un cliente) o "uno por cliente": se revisa con el cliente elegido
        const deOtra = await cuponesLib.revisarClienta(client, c, { cliente_id }, 'caja');
        if (deOtra) { await client.query('ROLLBACK'); return res.status(400).json({ error: deOtra }); }
        // Cupon "solo contado": no vale pagando en cuotas
        if (c.solo_contado) {
          const ids = (Array.isArray(pagos) && pagos.length ? pagos.map(p => parseInt(p.medio_pago_id)) : [parseInt(medio_pago_id)]).filter(n => n > 0);
          const enCuotas = ids.length ? (await client.query('SELECT 1 FROM medios_pago WHERE id = ANY($1::int[]) AND (COALESCE(cuotas, 1) > 1 OR con_interes) LIMIT 1', [ids])).rows.length > 0 : false;
          if (enCuotas) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'El cupón ' + c.codigo + ' vale solo pagando con efectivo, débito, transferencia o crédito en 1 cuota' }); }
        }
        cuponUsado = c;
        cuponId = c.id;
        // Si el cupon exige un monto minimo de compra para el descuento, y no se llega,
        // el cupon queda vinculado a la venta (para comision de influencer) pero sin descuento.
        const cumpleMinimo = !c.descuento_monto_minimo || subtotal >= parseFloat(c.descuento_monto_minimo);
        if (cumpleMinimo) {
          // Si el cupon tiene una condicion de medio de pago (ej: "15% en Transferencia"),
          // usamos el valor condicional cuando el medio de pago de la venta la cumple.
          const medioTexto = (medio_pago_nombre || '').toLowerCase();
          const cumpleCondicion = c.condicion_medio_pago && c.valor_condicional !== null
            && medioTexto.includes(String(c.condicion_medio_pago).toLowerCase());
          const valorAplicado = cumpleCondicion ? parseFloat(c.valor_condicional) : parseFloat(c.valor);
          descuento_total = c.tipo === '%' ? subtotal * (valorAplicado / 100) : valorAplicado;
        }
        await client.query('UPDATE cupones SET usos = usos + 1 WHERE codigo = $1', [cupon_codigo]);
      }
    }

    // Si el frontend manda el total con interés de cuotas, ese es el total real cobrado
    const total = (total_con_interes !== undefined && total_con_interes !== null)
      ? parseFloat(total_con_interes)
      : subtotal - descuento_total;

    // Numero de venta: el mas alto que existe + 1. (Antes se contaban las ventas y, si se habia
    // eliminado alguna, el numero se repetia y la base rechazaba la venta.) El candado evita que
    // dos ventas hechas en el mismo instante tomen el mismo numero.
    await client.query(`SELECT pg_advisory_xact_lock(hashtext(current_schema() || ':numero_venta'))`);
    const ultimo = await client.query(
      `SELECT COALESCE(MAX(NULLIF(regexp_replace(numero_factura, '[^0-9]', '', 'g'), '')::bigint), 0) AS n
         FROM ventas WHERE numero_factura LIKE 'F-%'`);
    const numero = 'F-' + String(parseInt(ultimo.rows[0].n) + 1).padStart(4, '0');

    // Se calcula reci\u00e9n ac\u00e1 porque depende de 'total', que se define m\u00e1s arriba.
    // Gift card: el saldo se descuenta aca mismo (en la misma operacion que la venta, asi nunca queda una venta pagada con
    // gift card sin descontar). Si la gift card ya se facturo al venderla (o es de migracion), esa parte no se factura de nuevo.
    // Sin gift_card_id (llamadas viejas) se sigue como antes: lo pagado con gift card se toma como ya facturado.
    const gcId = parseInt(req.body.gift_card_id) || null;
    let gcUsada = null, gcFacturada = null;
    if (gcId && totalGCInicial > 0) {
      gcUsada = (await client.query('SELECT * FROM gift_cards WHERE id = $1 FOR UPDATE', [gcId])).rows[0];
      if (!gcUsada) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'No encontramos la gift card' }); }
      if (req.body.gift_card_ya_canjeada !== true) {
        if (gcUsada.anulada === true || gcUsada.estado !== 'activa') { await client.query('ROLLBACK'); return res.status(400).json({ error: 'La gift card ' + gcUsada.codigo + ' no está activa' }); }
        if (parseFloat(gcUsada.saldo) + 0.005 < totalGCInicial) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'La gift card ' + gcUsada.codigo + ' tiene $' + parseFloat(gcUsada.saldo).toLocaleString('es-AR') + ' de saldo' }); }
      }
      gcFacturada = gcFactura.yaFacturada(gcUsada) ? totalGCInicial : 0;
    }
    // Cuenta en prueba permanente: la venta se guarda pero no se factura
    const estadoFacturacionInicial = (req.negocio && req.negocio.prueba_fija) || (es_preventa === true || (gcFacturada === null ? totalGCInicial : gcFacturada) >= total) ? 'no_aplica' : 'pendiente';

    let montoSenaInicial = (es_preventa === true) ? (parseFloat(monto_sena) || 0) : 0;
    // Seña/pago de preventa con uno o varios medios
    let tramosSena = [];
    if (es_preventa === true) {
      tramosSena = limpiarTramos(Array.isArray(sena_pagos) && sena_pagos.length ? sena_pagos
        : (montoSenaInicial > 0 ? [{ medio_pago_id: sena_medio_pago_id, medio_pago_nombre: sena_medio_pago_nombre, importe: montoSenaInicial }] : []));
      if (tramosSena.length) {
        const err = await nombrarTramos(client, tramosSena);
        if (err) { await client.query('ROLLBACK'); return res.status(400).json({ error: err }); }
        montoSenaInicial = Math.round(tramosSena.reduce((a, t) => a + t.importe, 0) * 100) / 100;
        if (montoSenaInicial > total + 0.5) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Lo que paga ahora no puede ser mayor al total' }); }
        sena_medio_pago_id = tramosSena[0].medio_pago_id;
        sena_medio_pago_nombre = tramosSena.map(t => t.medio_pago_nombre).join(' + ');
      } else montoSenaInicial = 0;
    }

    const venta = await client.query(
      `INSERT INTO ventas
        (numero_factura, cliente_id, tipo_factura, subtotal, descuento, total, canal, local_id,
         medio_pago_id, medio_pago, es_preventa, nombre_preventa, estado_pago,
         usuario_id, inicio_venta, duracion_segundos, monto_gift_card, preventa_local, referencia, cupon_id,
         estado_facturacion, monto_sena, sena_medio_pago_id, sena_medio_pago_nombre, sena_referencia, gc_facturada)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26) RETURNING *`,
      [
        numero, cliente_id, tipo_factura, subtotal, descuento_total, total,
        canal || 'presencial', local_id || 1,
        medio_pago_id || null, medio_pago_nombre || null,
        es_preventa === true, nombre_preventa || null,
        es_preventa === true ? 'reservado' : null,
        usuario_id || null, inicio_venta || null, duracion_segundos || null,
        parseFloat(monto_gift_card) || 0,
        es_preventa === true ? (local_id || 1) : null,
        referencia || null,
        cuponId,
        estadoFacturacionInicial,
        montoSenaInicial,
        montoSenaInicial > 0 ? (sena_medio_pago_id || null) : null,
        montoSenaInicial > 0 ? (sena_medio_pago_nombre || null) : null,
        montoSenaInicial > 0 ? (sena_referencia || null) : null,
        gcFacturada
      ]
    );
    if (cuponUsado) await cuponesLib.registrarUso(client, cuponUsado, { cliente_id }, { venta_id: venta.rows[0].id });
    if (hwJunta) {
      for (const x of hwJunta.cupones.slice(1)) await cuponesLib.registrarUso(client, x, { cliente_id }, { venta_id: venta.rows[0].id });
      await client.query('UPDATE ventas SET cupones_extra = $1 WHERE id = $2', [hwJunta.codigos.slice(1), venta.rows[0].id]).catch(() => {});
    }

    const ventaId = venta.rows[0].id;

    if (gcUsada && req.body.gift_card_ya_canjeada !== true) {
      const nuevoSaldo = Math.round((parseFloat(gcUsada.saldo) - totalGCInicial) * 100) / 100;
      await client.query('UPDATE gift_cards SET saldo = $1, estado = $2 WHERE id = $3', [nuevoSaldo, nuevoSaldo <= 0 ? 'agotada' : 'activa', gcUsada.id]);
      await client.query(`INSERT INTO gift_card_movimientos (gift_card_id, tipo, importe, saldo_resultante, venta_id, usuario_id) VALUES ($1, 'canje', $2, $3, $4, $5)`,
        [gcUsada.id, totalGCInicial, nuevoSaldo, ventaId, usuario_id || null]);
    }

    if (tramosSena.length) {
      await asegurarEtapaPagos();
      await guardarTramos(client, ventaId, tramosSena, 'sena');
    }

    // Pago mixto: si vienen varios pagos, se guardan en venta_pagos (las preventas usan sena_pagos).
    if (es_preventa !== true && Array.isArray(pagos) && pagos.length > 0) {
      for (const p of pagos) {
        const imp = parseFloat(p.importe) || 0;
        if (imp <= 0) continue;
        await client.query(
          `INSERT INTO venta_pagos (venta_id, medio_pago_id, medio_pago_nombre, importe, gift_card_id)
           VALUES ($1, $2, $3, $4, $5)`,
          [ventaId, p.medio_pago_id || null, p.medio_pago_nombre || null, imp, p.gift_card_id || null]
        );
      }
    }

    // Cuenta corriente (fiado): lo que se paga con ese medio queda como deuda del cliente.
    // Hace falta el cliente, y si tiene un limite de credito no se puede pasar.
    const montoCC = es_preventa === true ? 0 : await cc.montoEnCuentaCorriente(client, { pagos, medio_pago_id, total, monto_gift_card });
    if (montoCC > 0) {
      if (!cliente_id) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Para vender en cuenta corriente elegí el cliente.', cuenta_corriente: true });
      }
      const lim = await client.query('SELECT nombre, cc_limite FROM clientes WHERE id = $1', [cliente_id]);
      const limite = lim.rows[0] && lim.rows[0].cc_limite !== null ? parseFloat(lim.rows[0].cc_limite) : null;
      const saldo = await cc.saldoDe(client, cliente_id);
      if (limite !== null && saldo + montoCC > limite + 0.005) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `${lim.rows[0].nombre || 'El cliente'} ya debe $${saldo.toLocaleString('es-AR')} y su límite es $${limite.toLocaleString('es-AR')}: con esta venta lo pasaría. Cobrale una parte o subile el límite en Cuenta corriente.`, cuenta_corriente: true });
      }
      await client.query(
        `INSERT INTO cc_movimientos (cliente_id, tipo, importe, venta_id, numero_factura, local_id, usuario_id, usuario_nombre)
         VALUES ($1, 'cargo', $2, $3, $4, $5, $6, $7)`,
        [cliente_id, montoCC, ventaId, numero, local_id || 1, usuario_id || null, usuario_nombre || null]
      );
    }

    for (const item of items) {
      // Item de ajuste/diferencia (sin producto): se registra pero NO descuenta stock
      if (!item.producto_id) {
        await client.query(
          `INSERT INTO venta_items (venta_id, producto_id, cantidad, precio_unitario, subtotal)
           VALUES ($1, NULL, $2, $3, $4)`,
          [ventaId, item.cantidad, item.precio_unitario, item.precio_unitario * item.cantidad]
        );
        continue;
      }
      await client.query(
        `INSERT INTO venta_items (venta_id, producto_id, cantidad, precio_unitario, subtotal, variante_id, variante_valor)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [ventaId, item.producto_id, item.cantidad, item.precio_unitario, item.precio_unitario * item.cantidad, item.variante_id || null, item.variante_valor || null]
      );
      if (es_preventa === true) {
        // Preventa: RESERVA sobre el transito del local (no toca stock real ni transito, suma a reservado)
        if (local_id === 2) {
          await client.query(
            'UPDATE productos SET reservado_ush = COALESCE(reservado_ush, 0) + $1 WHERE id = $2',
            [item.cantidad, item.producto_id]
          );
        } else {
          await client.query(
            'UPDATE productos SET reservado_rg = COALESCE(reservado_rg, 0) + $1 WHERE id = $2',
            [item.cantidad, item.producto_id]
          );
        }
      } else if (item.variante_id) {
        // Venta de un producto CON variante (ej: Talle M): descuenta del stock de esa
        // variante puntual, no del producto general -- cada variante lleva su propio stock.
        const colStockVar = (local_id === 2 || local_id === '2') ? 'stock_ush' : 'stock_rg';
        await client.query(
          `UPDATE producto_variantes SET ${colStockVar} = COALESCE(${colStockVar}, 0) - $1 WHERE id = $2`,
          [item.cantidad, item.variante_id]
        );
      } else {
        // Venta normal: descuenta del stock del LOCAL donde se vende, y mantiene "stock" total sincronizado
        const colStock = (local_id === 2 || local_id === '2') ? 'stock_ush' : 'stock_rg';
        await client.query(
          `UPDATE productos SET ${colStock} = COALESCE(${colStock}, 0) - $1,
             stock = COALESCE(stock_rg, 0) + COALESCE(stock_ush, 0) - $1
           WHERE id = $2`,
          [item.cantidad, item.producto_id]
        );
      }
    }

    // Deja constancia de cada linea que se vendio sin stock suficiente, con su justificacion.
    for (const j of itemsJustificados) {
      await client.query(
        `INSERT INTO inconsistencias_stock
          (producto_id, producto_nombre, local_id, cantidad_vendida, stock_disponible, justificacion, venta_numero_factura, usuario_id, usuario_nombre)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [j.producto_id, j.nombre, local_id || 1, j.cantidad, j.stock_disponible, j.motivo, numero, usuario_id || null, usuario_nombre || null]
      );
    }

    // Descuento de insumos elegidos en el POS (bolsa, ticket, muestra, etc).
    // Solo en ventas reales, no en preventas. Permite stock negativo a proposito.
    if (es_preventa !== true && Array.isArray(insumos_usados) && insumos_usados.length > 0) {
      const colInsumo = local_id === 2 ? 'stock_ush' : 'stock_rg';
      for (const insumoId of insumos_usados) {
        const idNum = parseInt(insumoId);
        if (!idNum) continue;
        await client.query(
          `UPDATE insumos SET ${colInsumo} = ${colInsumo} - 1 WHERE id = $1`,
          [idNum]
        );
      }
    }

    // Las preventas no generan movimiento de caja hasta que se cobran... salvo la seña,
    // que es plata que entra de verdad hoy (aunque el producto siga en transito).
    // La parte pagada con gift card NO se cuenta (esa plata ya entró al emitir la gift card).
    // OJO: para una venta normal (no preventa), el ingreso en movimientos_caja_efectivo
    // (la "Caja" que se cuenta contra lo fisico) YA NO se acredita aca -- se acredita recien
    // cuando ARCA confirma la factura de verdad (ver arca.js). Asi, si una venta falla al
    // facturar y se vuelve a cargar por error, no queda plata fantasma sumada en la Caja.
    const montoGC = parseFloat(monto_gift_card) || 0;
    const ingresoCaja = total - montoGC;
    if (es_preventa !== true && ingresoCaja > 0) {
      await client.query(
        `INSERT INTO movimientos_caja (concepto, tipo, importe, referencia, local_id)
         VALUES ($1, 'I', $2, $3, $4)`,
        ['Venta ' + numero, ingresoCaja, numero, local_id || 1]
      );
    } else if (es_preventa === true && montoSenaInicial > 0) {
      await client.query(
        `INSERT INTO movimientos_caja (concepto, tipo, importe, referencia, local_id)
         VALUES ($1, 'I', $2, $3, $4)`,
        [(montoSenaInicial >= total - 0.5 ? 'Pago preventa ' : 'Seña preventa ') + numero, montoSenaInicial, sena_referencia || numero, local_id || 1]
      );
      await acreditarEfectivoEnCaja(client, {
        pagos: tramosSena, medio_pago_id: sena_medio_pago_id, medio_pago_nombre: sena_medio_pago_nombre, monto: montoSenaInicial,
        local_id: local_id || 1, usuario_id, concepto: (montoSenaInicial >= total - 0.5 ? 'Pago preventa ' : 'Seña preventa ') + numero
      });
    }

    if (cliente_id) {
      const puntos = Math.floor(total / 100);
      await client.query(
        'UPDATE clientes SET puntos = puntos + $1, total_compras = total_compras + $2 WHERE id = $3',
        [puntos, total, cliente_id]
      );
      // Nivel por lo que compro en total (lib/niveles.js)
      await recalcularNivel(client, cliente_id);
    }

    await client.query('COMMIT');
    // gift_card_canjeada: el saldo ya se desconto aca (el Punto de Venta no lo vuelve a descontar)
    res.status(201).json({ ...venta.rows[0], gift_card_canjeada: !!gcUsada && req.body.gift_card_ya_canjeada !== true, facturar: Math.max(0, Math.round((parseFloat(venta.rows[0].total) - (gcFacturada === null ? totalGCInicial : gcFacturada)) * 100) / 100) });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error(error);
    res.status(500).json({ error: 'Error al crear venta: ' + error.message });
  } finally {
    client.release();
  }
};

// Actualizar campos sueltos de una venta (ej: cancelar una preventa)
const update = async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { id } = req.params;
    const { estado } = req.body;

    const ventaRes = await client.query('SELECT * FROM ventas WHERE id = $1', [id]);
    if (ventaRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Venta no encontrada' });
    }
    const venta = ventaRes.rows[0];

    // Si se cancela una preventa que tenia reserva activa, liberar lo reservado
    if (estado === 'cancelada' && venta.es_preventa === true && venta.estado_pago === 'reservado') {
      const items = await client.query('SELECT * FROM venta_items WHERE venta_id = $1', [id]);
      for (const item of items.rows) {
        if (venta.preventa_local === 2) {
          await client.query(
            'UPDATE productos SET reservado_ush = GREATEST(COALESCE(reservado_ush, 0) - $1, 0) WHERE id = $2',
            [item.cantidad, item.producto_id]
          );
        } else {
          await client.query(
            'UPDATE productos SET reservado_rg = GREATEST(COALESCE(reservado_rg, 0) - $1, 0) WHERE id = $2',
            [item.cantidad, item.producto_id]
          );
        }
      }
    }

    await client.query('UPDATE ventas SET estado_pago = $1 WHERE id = $2', [estado, id]);
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error(error);
    res.status(500).json({ error: 'Error al actualizar venta' });
  } finally {
    client.release();
  }
};

// Confirmar entrega de una preventa: el cliente vino a retirar.
// Descuenta del STOCK REAL (ya llego al local) y libera la reserva correspondiente.
// No crea una venta nueva: la preventa pasa a ser la venta confirmada.
const confirmarEntrega = async (req, res) => {
  await require('../lib/preventasFactura').asegurar(); // columna entregado_en
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { id } = req.params;
    const { total_con_interes, usuario_id } = req.body;
    let { medio_pago_id, medio_pago_nombre } = req.body;

    const ventaRes = await client.query('SELECT * FROM ventas WHERE id = $1 FOR UPDATE', [id]);
    if (ventaRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Preventa no encontrada' });
    }
    const venta = ventaRes.rows[0];

    if (venta.es_preventa !== true) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Esta venta no es una preventa' });
    }
    if (venta.estado_pago === 'confirmada') {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Esta preventa ya fue confirmada' });
    }

    const itemsRes = await client.query('SELECT * FROM venta_items WHERE venta_id = $1', [id]);
    const items = itemsRes.rows;
    const esUsh = venta.preventa_local === 2;

    const colStockPreventa = esUsh ? 'stock_ush' : 'stock_rg';
    for (const item of items) {
      // Verificar que haya stock real suficiente en el LOCAL de la preventa antes de descontar
      const prodRes = await client.query(`SELECT ${colStockPreventa} AS stock_local, nombre FROM productos WHERE id = $1`, [item.producto_id]);
      const stockActual = prodRes.rows[0]?.stock_local || 0;
      if (stockActual < item.cantidad) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          error: 'Stock insuficiente para "' + (prodRes.rows[0]?.nombre || 'producto') + '". Disponible: ' + stockActual + ', se necesitan: ' + item.cantidad + '. Puede que la mercaderia aun no haya llegado.'
        });
      }
      // Descuenta del stock real del local (el cliente se lo lleva) y sincroniza el total
      await client.query(
        `UPDATE productos SET ${colStockPreventa} = COALESCE(${colStockPreventa}, 0) - $1,
           stock = COALESCE(stock_rg, 0) + COALESCE(stock_ush, 0) - $1
         WHERE id = $2`,
        [item.cantidad, item.producto_id]
      );
      // Libera la reserva (ya no esta "comprometido", ya se entrego)
      if (esUsh) {
        await client.query(
          'UPDATE productos SET reservado_ush = GREATEST(COALESCE(reservado_ush, 0) - $1, 0) WHERE id = $2',
          [item.cantidad, item.producto_id]
        );
      } else {
        await client.query(
          'UPDATE productos SET reservado_rg = GREATEST(COALESCE(reservado_rg, 0) - $1, 0) WHERE id = $2',
          [item.cantidad, item.producto_id]
        );
      }
    }

    // Si se eligio un medio de pago distinto (o no se habia definido), actualizarlo
    let totalFinal = (total_con_interes !== undefined && total_con_interes !== null)
      ? parseFloat(total_con_interes)
      : parseFloat(venta.total);
    const montoGC = parseFloat(venta.monto_gift_card) || 0;
    const montoSenaYaPagada = parseFloat(venta.monto_sena) || 0;
    const medioSaldoNombre = medio_pago_nombre || null;

    // El saldo se puede pagar con uno o varios medios (pagos: [{medio_pago_id, importe}])
    const tramosSaldo = limpiarTramos(req.body.pagos);
    if (tramosSaldo.length) {
      const err = await nombrarTramos(client, tramosSaldo);
      if (err) { await client.query('ROLLBACK'); return res.status(400).json({ error: err }); }
      const saldo = parseFloat(venta.total) - montoGC - montoSenaYaPagada;
      const suma = tramosSaldo.reduce((a, t) => a + t.importe, 0);
      if (Math.abs(suma - saldo) >= 1) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'La suma de los pagos ($' + suma.toLocaleString('es-AR') + ') tiene que ser igual a lo que falta ($' + saldo.toLocaleString('es-AR') + ')' }); }
      totalFinal = parseFloat(venta.total) - saldo + suma;
      medio_pago_id = tramosSaldo[0].medio_pago_id;
    }
    // Medio de pago de la venta: todos los que se usaron (seña + saldo), sin repetir
    const anteriores = (venta.sena_medio_pago_nombre && montoSenaYaPagada > 0) ? venta.sena_medio_pago_nombre.split(' + ') : [];
    const delSaldo = tramosSaldo.length ? tramosSaldo.map(t => t.medio_pago_nombre) : (medioSaldoNombre && totalFinal - montoGC - montoSenaYaPagada > 0.5 ? [medioSaldoNombre] : []);
    const todos = [...new Set([...anteriores, ...delSaldo].filter(Boolean))];
    if (todos.length) medio_pago_nombre = todos.join(' + ');

    // Al entregarse, la preventa se factura en ARCA por el total (seña + saldo), como una venta normal
    // (la pantalla la emite enseguida; si ARCA falla, queda en "pendientes de facturar" para reintentar)
    await client.query(
      `UPDATE ventas SET
        estado_pago = 'confirmada',
        medio_pago_id = COALESCE($1, medio_pago_id),
        medio_pago = COALESCE($2, medio_pago),
        total = $3,
        entregado_en = NOW(),
        estado_facturacion = CASE WHEN NOT $5 AND COALESCE(cae, '') = '' AND $3 - COALESCE(gc_facturada, monto_gift_card, 0) > 0 THEN 'pendiente' ELSE estado_facturacion END
       WHERE id = $4`,
      [medio_pago_id || null, medio_pago_nombre || null, totalFinal, id, !!(req.negocio && req.negocio.prueba_fija)]
    );

    // Ahora si genera el movimiento de caja, porque recien ahora se cobra el saldo.
    // Si hubo una seña, esa plata ya entro a caja cuando se cargo la preventa: no se vuelve a cobrar.
    const ingresoCaja = Math.round((totalFinal - montoGC - montoSenaYaPagada) * 100) / 100;

    // Detalle por medio de pago (para Finanzas): la seña (si era de antes y no estaba anotada) y el saldo
    const conPagos = (await client.query(`SELECT to_regclass('venta_pagos') AS t`)).rows[0].t;
    if (conPagos) {
      await asegurarEtapaPagos();
      const yaAnotados = (await client.query('SELECT COUNT(*)::int AS n FROM venta_pagos WHERE venta_id = $1', [id])).rows[0].n;
      let anotados = yaAnotados;
      if (!yaAnotados && montoSenaYaPagada > 0 && (venta.sena_medio_pago_id || venta.sena_medio_pago_nombre)) {
        await guardarTramos(client, id, [{ medio_pago_id: venta.sena_medio_pago_id || null, medio_pago_nombre: venta.sena_medio_pago_nombre || null, importe: montoSenaYaPagada }], 'sena');
        anotados = 1;
      }
      if (anotados || tramosSaldo.length) {
        const saldoTramos = tramosSaldo.length ? tramosSaldo
          : (ingresoCaja > 0 ? [{ medio_pago_id: medio_pago_id || null, medio_pago_nombre: medioSaldoNombre, importe: ingresoCaja }] : []);
        await guardarTramos(client, id, saldoTramos, 'saldo');
      }
    }
    if (ingresoCaja > 0) {
      const conceptoEntrega = (montoSenaYaPagada > 0 ? 'Saldo entrega preventa ' : 'Entrega preventa ') + (venta.numero_factura || '');
      await client.query(
        `INSERT INTO movimientos_caja (concepto, tipo, importe, referencia, local_id)
         VALUES ($1, 'I', $2, $3, $4)`,
        [conceptoEntrega, ingresoCaja, venta.numero_factura, venta.local_id || 1]
      );
      await acreditarEfectivoEnCaja(client, {
        pagos: tramosSaldo.length ? tramosSaldo : null, medio_pago_id, medio_pago_nombre: medioSaldoNombre, monto: ingresoCaja,
        local_id: venta.local_id || 1, usuario_id, concepto: conceptoEntrega
      });
    }

    await client.query('COMMIT');
    const actualizada = await pool.query('SELECT * FROM ventas WHERE id = $1', [id]);
    res.json(actualizada.rows[0]);
  } catch (error) {
    await client.query('ROLLBACK');
    console.error(error);
    res.status(500).json({ error: 'Error al confirmar entrega: ' + error.message });
  } finally {
    client.release();
  }
};

const getResumenHoy = async (req, res) => {
  try {
    const { local_id } = req.query;
    let query = `
      SELECT COUNT(*) AS cantidad_ventas, SUM(total) AS total_vendido, AVG(total) AS ticket_promedio
      FROM ventas WHERE DATE(creado_en) = CURRENT_DATE
    `;
    const params = [];
    if (local_id) { params.push(local_id); query += ` AND local_id = $${params.length}`; }
    const result = await pool.query(query, params);
    res.json(result.rows[0]);
  } catch (error) {
    res.status(500).json({ error: 'Error al obtener resumen' });
  }
};

const getResumenMes = async (req, res) => {
  try {
    const { local_id } = req.query;
    let query = `
      SELECT COUNT(*) AS cantidad_ventas, SUM(total) AS total_vendido
      FROM ventas WHERE DATE_TRUNC('month', creado_en) = DATE_TRUNC('month', CURRENT_DATE)
    `;
    const params = [];
    if (local_id) { params.push(local_id); query += ` AND local_id = $${params.length}`; }
    const result = await pool.query(query, params);
    res.json(result.rows[0]);
  } catch (error) {
    res.status(500).json({ error: 'Error al obtener resumen del mes' });
  }
};

// Registrar una VENTA ONLINE (ya facturada en la tienda online).
// Descuenta stock del local indicado, suma al cierre, NO factura en ARCA.
const crearOnline = async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { items, total, medio_pago_id, medio_pago_nombre, local_id, usuario_id, referencia, fecha, cliente_id, pagos, cupon_codigo,
            plataforma, comprobante_externo, costo_envio, forzar } = req.body;
    const plataformaTxt = plataforma ? String(plataforma).trim().slice(0, 40) : null;
    const referenciaTxt = referencia ? String(referencia).trim() : null;
    const envio = Math.max(parseFloat(costo_envio) || 0, 0);

    // Evitar cargar dos veces el mismo pedido de la misma plataforma
    if (plataformaTxt && referenciaTxt && !forzar) {
      const dup = await client.query(
        `SELECT numero_factura, creado_en FROM ventas
          WHERE canal = 'online' AND LOWER(plataforma) = LOWER($1) AND LOWER(TRIM(referencia)) = LOWER($2)
          LIMIT 1`,
        [plataformaTxt, referenciaTxt]
      );
      if (dup.rows.length > 0) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'pedido_duplicado', numero_factura: dup.rows[0].numero_factura, creado_en: dup.rows[0].creado_en });
      }
    }
    // Si viene fecha, se usa esa (para ventas online de dias anteriores). Si no, ahora.
    // Si viene solo la fecha (YYYY-MM-DD), guardarla al mediodia para que ningun
    // corrimiento de zona horaria la cambie de dia.
    let fechaVenta = null;
    if (fecha) {
      const soloFecha = String(fecha).slice(0, 10);
      fechaVenta = (soloFecha.length === 10 && soloFecha[4] === '-') ? (soloFecha + ' 12:00:00') : fecha;
    }

    if (!items || !Array.isArray(items) || items.length === 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'La venta online no tiene productos' });
    }
    const totalNum = parseFloat(total) || 0;

    let subtotal = 0;
    for (const item of items) subtotal += item.precio_unitario * item.cantidad;

    // Cupon (ej: codigo de influencer) - solo se registra el vinculo, el total ya viene calculado.
    let cuponId = null;
    if (cupon_codigo) {
      const cupon = await client.query('SELECT * FROM cupones WHERE codigo = $1 AND activo = TRUE', [cupon_codigo]);
      if (cupon.rows.length > 0) {
        cuponId = cupon.rows[0].id;
        await client.query('UPDATE cupones SET usos = usos + 1 WHERE codigo = $1', [cupon_codigo]);
      }
    }

    // El numero sale del id de la venta (antes se contaban las ventas y, despues de
    // borrar una, el numero se podia repetir).
    const venta = await client.query(
      `INSERT INTO ventas
        (numero_factura, cliente_id, tipo_factura, subtotal, descuento, total, canal, local_id,
         medio_pago_id, medio_pago, es_preventa, estado_pago, usuario_id, creado_en, cupon_id, estado_facturacion,
         referencia, plataforma, comprobante_externo, costo_envio)
       VALUES ('ON-TMP', $8, NULL, $1, 0, $2, 'online', $3, $4, $5, FALSE, 'pagado', $6, COALESCE($7::timestamp, NOW()), $9, 'no_aplica',
         $10, $11, $12, $13) RETURNING *`,
      [subtotal, totalNum, local_id || 1, medio_pago_id || null, medio_pago_nombre || null, usuario_id || null, fechaVenta, cliente_id || null, cuponId,
       referenciaTxt, plataformaTxt, comprobante_externo ? String(comprobante_externo).trim() : null, envio]
    );
    const ventaId = venta.rows[0].id;
    const numero = 'ON-' + String(ventaId).padStart(4, '0');
    await client.query('UPDATE ventas SET numero_factura = $1 WHERE id = $2', [numero, ventaId]);
    venta.rows[0].numero_factura = numero;

    // Pago mixto: si vienen varios pagos, se guardan en venta_pagos.
    if (Array.isArray(pagos) && pagos.length > 0) {
      for (const p of pagos) {
        const imp = parseFloat(p.importe) || 0;
        if (imp <= 0) continue;
        await client.query(
          `INSERT INTO venta_pagos (venta_id, medio_pago_id, medio_pago_nombre, importe)
           VALUES ($1, $2, $3, $4)`,
          [ventaId, p.medio_pago_id || null, p.medio_pago_nombre || null, imp]
        );
      }
    }

    const colStock = (local_id === 2 || local_id === '2') ? 'stock_ush' : 'stock_rg';
    for (const item of items) {
      await client.query(
        `INSERT INTO venta_items (venta_id, producto_id, cantidad, precio_unitario, subtotal)
         VALUES ($1, $2, $3, $4, $5)`,
        [ventaId, item.producto_id, item.cantidad, item.precio_unitario, item.precio_unitario * item.cantidad]
      );
      // Descuenta del stock del local y sincroniza el total
      await client.query(
        `UPDATE productos SET ${colStock} = COALESCE(${colStock}, 0) - $1,
           stock = COALESCE(stock_rg, 0) + COALESCE(stock_ush, 0) - $1
         WHERE id = $2`,
        [item.cantidad, item.producto_id]
      );
    }

    // Suma al cierre de caja como ingreso (identificado como venta online)
    if (totalNum > 0) {
      await client.query(
        `INSERT INTO movimientos_caja (concepto, tipo, importe, referencia, local_id, creado_en)
         VALUES ($1, 'I', $2, $3, $4, COALESCE($5::timestamp, NOW()))`,
        ['Venta online ' + numero + (plataformaTxt ? ' ' + plataformaTxt : '') + (referenciaTxt ? ' (' + referenciaTxt + ')' : ''), totalNum, numero, local_id || 1, fechaVenta]
      );
    }

    // Si la venta online tiene cliente, sumar puntos (1 cada $100) y recalcular nivel
    if (cliente_id) {
      const pts = Math.floor(totalNum / 100);
      if (pts > 0) {
        const upd = await client.query(
          'UPDATE clientes SET puntos = COALESCE(puntos, 0) + $1 WHERE id = $2 RETURNING puntos',
          [pts, cliente_id]
        );
        if (upd.rows.length > 0) await recalcularNivel(client, cliente_id);
      }
    }

    await client.query('COMMIT');
    res.status(201).json(venta.rows[0]);
  } catch (error) {
    await client.query('ROLLBACK');
    console.error(error);
    res.status(500).json({ error: 'Error al registrar venta online: ' + error.message });
  } finally {
    client.release();
  }
};

// Eliminar una venta online (revierte stock y borra el movimiento de caja)
const eliminarOnline = async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { id } = req.params;

    const ventaRes = await client.query("SELECT * FROM ventas WHERE id = $1 AND canal = 'online'", [id]);
    if (ventaRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Venta online no encontrada' });
    }
    const venta = ventaRes.rows[0];

    // Revertir stock de cada item al local de la venta
    const colStock = (venta.local_id === 2) ? 'stock_ush' : 'stock_rg';
    const items = await client.query('SELECT producto_id, cantidad FROM venta_items WHERE venta_id = $1', [id]);
    for (const it of items.rows) {
      if (it.producto_id) {
        await client.query(
          `UPDATE productos SET ${colStock} = COALESCE(${colStock},0) + $1,
             stock = COALESCE(stock_rg,0) + COALESCE(stock_ush,0) + $1
           WHERE id = $2`,
          [it.cantidad, it.producto_id]
        );
      }
    }

    // Borrar movimiento de caja, pagos, items y venta
    await client.query('DELETE FROM movimientos_caja WHERE referencia = $1', [venta.numero_factura]);
    await client.query('DELETE FROM venta_pagos WHERE venta_id = $1', [id]);
    await client.query('DELETE FROM venta_items WHERE venta_id = $1', [id]);
    await client.query('DELETE FROM ventas WHERE id = $1', [id]);

    await client.query('COMMIT');
    res.json({ ok: true, mensaje: 'Venta online eliminada y stock revertido' });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error(error);
    res.status(500).json({ error: 'Error al eliminar venta online: ' + error.message });
  } finally {
    client.release();
  }
};

// Editar una venta online (fecha, local, monto, y opcionalmente los productos).
// Si vienen "items", reemplaza los productos de la venta: repone el stock de lo que
// se llevaba antes y descuenta el stock de lo nuevo (asi funciona un cambio de producto).
const editarOnline = async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { id } = req.params;
    const { total, local_id, fecha, items, usuario_id, usuario_nombre } = req.body;
    const tiene = (k) => Object.prototype.hasOwnProperty.call(req.body, k);

    const ventaRes = await client.query("SELECT * FROM ventas WHERE id = $1 AND canal = 'online'", [id]);
    if (ventaRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Venta online no encontrada' });
    }
    const ventaActual = ventaRes.rows[0];
    const itemsAntesDeTocar = (await client.query(
      `SELECT vi.producto_id, vi.cantidad, vi.precio_unitario, p.nombre
       FROM venta_items vi LEFT JOIN productos p ON p.id = vi.producto_id
       WHERE vi.venta_id = $1`, [id]
    )).rows;

    // Preparar fecha al mediodia si viene solo dia
    let fechaVenta = null;
    if (fecha) {
      const soloFecha = String(fecha).slice(0, 10);
      fechaVenta = (soloFecha.length === 10 && soloFecha[4] === '-') ? (soloFecha + ' 12:00:00') : fecha;
    }

    const nuevoLocal = (local_id !== undefined && local_id !== null) ? (Number(local_id) === 2 ? 2 : 1) : ventaActual.local_id;
    let nuevoTotal = (total !== undefined && total !== null) ? parseFloat(total) : ventaActual.total;

    if (Array.isArray(items) && items.length > 0) {
      const colStockAnterior = (ventaActual.local_id === 2) ? 'stock_ush' : 'stock_rg';
      const colStockNuevo = (nuevoLocal === 2) ? 'stock_ush' : 'stock_rg';

      // Reponer el stock de los productos que se llevaba antes de la edicion
      for (const it of itemsAntesDeTocar) {
        if (it.producto_id) {
          await client.query(
            `UPDATE productos SET ${colStockAnterior} = COALESCE(${colStockAnterior},0) + $1,
               stock = COALESCE(stock_rg,0) + COALESCE(stock_ush,0) + $1
             WHERE id = $2`,
            [it.cantidad, it.producto_id]
          );
        }
      }
      await client.query('DELETE FROM venta_items WHERE venta_id = $1', [id]);

      // Cargar los productos nuevos y descontar su stock
      let nuevoSubtotal = 0;
      for (const item of items) {
        const cantidad = parseInt(item.cantidad) || 0;
        const precioUnitario = parseFloat(item.precio_unitario) || 0;
        if (cantidad <= 0) continue;
        nuevoSubtotal += precioUnitario * cantidad;
        await client.query(
          `INSERT INTO venta_items (venta_id, producto_id, cantidad, precio_unitario, subtotal)
           VALUES ($1, $2, $3, $4, $5)`,
          [id, item.producto_id, cantidad, precioUnitario, precioUnitario * cantidad]
        );
        if (item.producto_id) {
          await client.query(
            `UPDATE productos SET ${colStockNuevo} = COALESCE(${colStockNuevo}, 0) - $1,
               stock = COALESCE(stock_rg, 0) + COALESCE(stock_ush, 0) - $1
             WHERE id = $2`,
            [cantidad, item.producto_id]
          );
        }
      }
      // El total de una venta con productos es la suma de los productos mas el envio
      const envioEdit = tiene('costo_envio') ? Math.max(parseFloat(req.body.costo_envio) || 0, 0) : (parseFloat(ventaActual.costo_envio) || 0);
      nuevoTotal = nuevoSubtotal + envioEdit;
    }

    await client.query(
      `UPDATE ventas SET total = $1, subtotal = $1, local_id = $2, creado_en = COALESCE($3::timestamp, creado_en) WHERE id = $4`,
      [nuevoTotal, nuevoLocal, fechaVenta, id]
    );
    // Datos del canal online (solo si vinieron)
    await client.query(
      `UPDATE ventas SET
         plataforma = CASE WHEN $1 THEN $2 ELSE plataforma END,
         referencia = CASE WHEN $3 THEN $4 ELSE referencia END,
         comprobante_externo = CASE WHEN $5 THEN $6 ELSE comprobante_externo END,
         costo_envio = CASE WHEN $7 THEN $8 ELSE costo_envio END,
         subtotal = total - COALESCE(CASE WHEN $7 THEN $8 ELSE costo_envio END, 0)
       WHERE id = $9`,
      [tiene('plataforma'), req.body.plataforma || null, tiene('referencia'), req.body.referencia || null,
       tiene('comprobante_externo'), req.body.comprobante_externo || null,
       tiene('costo_envio'), Math.max(parseFloat(req.body.costo_envio) || 0, 0), id]
    );

    // Actualizar el movimiento de caja asociado
    await client.query(
      `UPDATE movimientos_caja SET importe = $1, local_id = $2, creado_en = COALESCE($3::timestamp, creado_en) WHERE referencia = $4`,
      [nuevoTotal, nuevoLocal, fechaVenta, ventaActual.numero_factura]
    );

    // Dejar registro de la modificacion para que el jefe pueda auditar que se cambio y quien lo hizo
    const itemsDespuesDelCambio = (await client.query(
      `SELECT vi.producto_id, vi.cantidad, vi.precio_unitario, p.nombre
       FROM venta_items vi LEFT JOIN productos p ON p.id = vi.producto_id
       WHERE vi.venta_id = $1`, [id]
    )).rows;
    await client.query(
      `INSERT INTO anulaciones (tipo, referencia_id, referencia_codigo, motivo, usuario_id, usuario_nombre, detalle_json)
       VALUES ('venta_online_editada', $1, $2, $3, $4, $5, $6)`,
      [
        id, ventaActual.numero_factura, 'Edicion de venta online',
        usuario_id || null, usuario_nombre || null,
        JSON.stringify({
          items_anteriores: itemsAntesDeTocar,
          items_nuevos: itemsDespuesDelCambio,
          total_anterior: parseFloat(ventaActual.total),
          total_nuevo: nuevoTotal,
          local_anterior: ventaActual.local_id,
          local_nuevo: nuevoLocal
        })
      ]
    );

    await client.query('COMMIT');
    res.json({ ok: true, mensaje: 'Venta online actualizada' });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error(error);
    res.status(500).json({ error: 'Error al editar venta online: ' + error.message });
  } finally {
    client.release();
  }
};

// Productos vendidos en un dia puntual, con la cantidad total y el stock actual de cada uno
// (para el detalle dentro de Cierre de Caja).
const getProductosVendidosDia = async (req, res) => {
  try {
    const { fecha, local_id } = req.query;
    if (!fecha) return res.status(400).json({ error: 'Falta la fecha' });
    const localNum = local_id === '2' || local_id === 2 ? 2 : 1;
    const colStock = localNum === 2 ? 'stock_ush' : 'stock_rg';

    const sqlVentas = `SELECT vi.producto_id, vi.cantidad, ${IMPORTE_VI} AS total
       FROM venta_items vi
       JOIN ventas v ON vi.venta_id = v.id
       WHERE v.local_id = $1 AND DATE(v.creado_en) = $2
         AND v.es_preventa = FALSE AND v.canal != 'prueba'`;
    const DIA_AR = (col) => `((${col} AT TIME ZONE current_setting('TimeZone')) AT TIME ZONE 'America/Argentina/Buenos_Aires')::date`;
    const agrupar = (union) => `SELECT p.id AS producto_id, p.nombre, p.marca, p.${colStock} AS stock_actual,
              SUM(x.cantidad) AS cantidad_vendida, SUM(x.total) AS total_facturado
       FROM (${union}) x JOIN productos p ON x.producto_id = p.id
       GROUP BY p.id, p.nombre, p.marca, p.${colStock}
       ORDER BY total_facturado DESC`;
    let r;
    try {
      // Las compras de la tienda web cobradas online (Mercado Pago, transferencia confirmada, GoCuotas) cuentan el dia en que se cobraron,
      // aunque todavia no las hayan retirado: igual que en el total del cierre. La venta que se registra despues en la caja
      // (cuando las retiran) no se vuelve a contar.
      await require('../lib/tienda').asegurar();
      r = await pool.query(agrupar(`
        ${sqlVentas}
          AND NOT EXISTS (SELECT 1 FROM tienda_pedidos tpw WHERE tpw.venta_id = v.id AND tpw.pagado_en IS NOT NULL
            AND tpw.pago IN ('mp', 'transferencia', 'gocuotas'))
        UNION ALL
        SELECT ti.producto_id, ti.cantidad, ti.cantidad * ti.precio
        FROM tienda_pedido_items ti JOIN tienda_pedidos tp ON tp.id = ti.pedido_id
        WHERE tp.local_id = $1 AND tp.pago IN ('mp', 'transferencia', 'gocuotas') AND tp.pagado_en IS NOT NULL
          AND ${DIA_AR('tp.pagado_en')} = $2::date AND tp.estado <> 'cancelado' AND COALESCE(tp.tipo, '') <> 'giftcard'
          AND NOT COALESCE(ti.preventa, FALSE) AND ti.producto_id IS NOT NULL`), [localNum, fecha]);
    } catch (e) {
      // Negocio sin tienda online: solo las ventas del local
      r = await pool.query(agrupar(sqlVentas), [localNum, fecha]);
    }
    res.json(r.rows);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Error al obtener productos vendidos: ' + error.message });
  }
};

// Corregir el precio de una preventa que todavia no se entrego. Caso tipico: se vendio con una promo y el
// cliente ya pago todo, pero el total quedo con el precio normal y figura que "falta saldar". Se cambia el
// precio de cada producto (precio final que paga) y el total pasa a ser la suma. Lo que ya pago no se toca.
// Queda registrado quien lo cambio, cuando y los precios de antes (columna preventa_ajustes).
const corregirPrecioPreventa = async (req, res) => {
  const u = req.usuario || {};
  let puede = u.rol === 'jefe' || u.rol === 'admin' || u.rol === 'administrativo' || Number(u.rol_id) === 1;
  if (!puede) {
    try { puede = (await pool.query(`SELECT 1 FROM permisos_usuario WHERE usuario_id = $1 AND permiso IN ('inventario.editar', 'ventas.editar')`, [u.id])).rows.length > 0; } catch (e) {}
  }
  if (!puede) return res.status(403).json({ error: 'No tenés permiso para cambiar el precio de una preventa' });
  const nuevos = Array.isArray((req.body || {}).items) ? req.body.items : [];
  if (!nuevos.length) return res.status(400).json({ error: 'Faltan los precios' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('ALTER TABLE ventas ADD COLUMN IF NOT EXISTS preventa_ajustes JSONB');
    const v = (await client.query('SELECT to_jsonb(v) AS j FROM ventas v WHERE id = $1 FOR UPDATE', [req.params.id])).rows[0];
    if (!v) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'No se encontró la preventa' }); }
    const venta = v.j;
    if (venta.es_preventa !== true || venta.estado_pago !== 'reservado' || venta.anulada === true) {
      await client.query('ROLLBACK'); return res.status(400).json({ error: 'Solo se puede corregir el precio de una preventa que todavía no se entregó' });
    }
    const items = (await client.query('SELECT id, producto_id, cantidad, precio_unitario FROM venta_items WHERE venta_id = $1 ORDER BY id', [venta.id])).rows;
    const porId = Object.fromEntries(nuevos.map(x => [Number(x.id), parseFloat(x.precio_unitario)]));
    const antes = [];
    let suma = 0;
    for (const it of items) {
      let precio = porId[it.id];
      if (precio === undefined || Number.isNaN(precio)) precio = parseFloat(it.precio_unitario);
      if (!(precio >= 0) || precio > 1e9) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Revisá los precios: tienen que ser números positivos' }); }
      precio = Math.round(precio * 100) / 100;
      if (precio !== parseFloat(it.precio_unitario)) {
        antes.push({ item_id: it.id, producto_id: it.producto_id, antes: parseFloat(it.precio_unitario), despues: precio });
        await client.query('UPDATE venta_items SET precio_unitario = $1, subtotal = $2 WHERE id = $3', [precio, Math.round(precio * it.cantidad * 100) / 100, it.id]);
      }
      suma += precio * it.cantidad;
    }
    suma = Math.round(suma * 100) / 100;
    const envio = parseFloat(venta.costo_envio) || 0;
    const total = Math.round((suma + envio) * 100) / 100;
    const pagado = (parseFloat(venta.monto_sena) || 0) + (parseFloat(venta.monto_gift_card) || 0);
    if (total + 0.5 < pagado) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'El total nuevo (' + total + ') no puede ser menor a lo que ya pagó (' + pagado + ')' }); }
    if (!antes.length && Math.abs(total - parseFloat(venta.total)) < 0.01) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'No cambió ningún precio' }); }
    let quien = null;
    try { quien = (await client.query('SELECT nombre FROM usuarios WHERE id = $1', [u.id])).rows[0]?.nombre || null; } catch (e) {}
    const registro = { fecha: new Date().toISOString(), usuario_id: u.id || null, usuario: quien || u.email || null, total_antes: parseFloat(venta.total), total_despues: total, items: antes };
    await client.query(`UPDATE ventas SET subtotal = $1, total = $2, descuento = 0,
        preventa_ajustes = COALESCE(preventa_ajustes, '[]'::jsonb) || $3::jsonb WHERE id = $4`,
      [suma, total, JSON.stringify([registro]), venta.id]);
    await client.query('COMMIT');
    res.json({ ok: true, total, pagado, falta: Math.max(0, Math.round((total - pagado) * 100) / 100) });
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (x) {}
    console.error('[preventa] corregir precio:', e.message);
    res.status(500).json({ error: 'No se pudo cambiar el precio. No se cambió nada.' });
  } finally { client.release(); }
};

// Pasar una venta al otro local (ej: se vendio con el sistema en Rio Grande pero fue en Ushuaia).
// Mueve todo junto: el stock (vuelve al local de antes y se descuenta del nuevo), los movimientos de caja
// y el efectivo de esa venta, y el local de la venta (reportes, ventas por local). La factura de ARCA no se toca.
// Queda registrado quien lo cambio y cuando (columna cambios_local).
const cambiarLocalVenta = async (req, res) => {
  const u = req.usuario || {};
  let puede = u.rol === 'jefe' || u.rol === 'admin' || u.rol === 'administrativo' || Number(u.rol_id) === 1;
  if (!puede) {
    try { puede = (await pool.query(`SELECT 1 FROM permisos_usuario WHERE usuario_id = $1 AND permiso IN ('ventas.anular', 'ventas.editar')`, [u.id])).rows.length > 0; } catch (e) {}
  }
  if (!puede) return res.status(403).json({ error: 'No tenés permiso para cambiar el local de una venta' });
  const nuevo = Number((req.body || {}).local_id) === 2 ? 2 : Number((req.body || {}).local_id) === 1 ? 1 : null;
  if (!nuevo) return res.status(400).json({ error: 'Elegí el local' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('ALTER TABLE ventas ADD COLUMN IF NOT EXISTS cambios_local JSONB');
    const venta = (await client.query('SELECT * FROM ventas WHERE id = $1 FOR UPDATE', [req.params.id])).rows[0];
    if (!venta) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'No se encontró la venta' }); }
    if (venta.anulada) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'La venta está anulada' }); }
    if (venta.es_preventa === true) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Las preventas no se pueden cambiar de local desde acá' }); }
    const antes = Number(venta.local_id) === 2 ? 2 : 1;
    if (antes === nuevo) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'La venta ya es de ese local' }); }
    const colA = antes === 2 ? 'stock_ush' : 'stock_rg', colN = nuevo === 2 ? 'stock_ush' : 'stock_rg';
    // Stock: vuelve al local de antes y sale del nuevo
    const items = (await client.query('SELECT producto_id, variante_id, cantidad FROM venta_items WHERE venta_id = $1', [venta.id])).rows;
    for (const it of items) {
      if (!it.producto_id) continue; // linea de ajuste
      if (it.variante_id) {
        await client.query(`UPDATE producto_variantes SET ${colA} = COALESCE(${colA}, 0) + $1, ${colN} = COALESCE(${colN}, 0) - $1 WHERE id = $2`, [it.cantidad, it.variante_id]);
      } else {
        await client.query(`UPDATE productos SET ${colA} = COALESCE(${colA}, 0) + $1, ${colN} = COALESCE(${colN}, 0) - $1 WHERE id = $2`, [it.cantidad, it.producto_id]);
      }
    }
    // Caja: los cobros de esa venta pasan al otro local (y el efectivo que se acredito automaticamente)
    const caja = venta.numero_factura ? await client.query('UPDATE movimientos_caja SET local_id = $1 WHERE referencia = $2 AND local_id IS DISTINCT FROM $1', [nuevo, venta.numero_factura]) : { rowCount: 0 };
    const efectivo = venta.numero_factura ? await client.query(`UPDATE movimientos_caja_efectivo SET local_id = $1 WHERE concepto = $2 AND tipo = 'ingreso' AND local_id IS DISTINCT FROM $1`, [nuevo, 'Venta ' + venta.numero_factura]) : { rowCount: 0 };
    // Cuenta corriente: si se vendio fiado, el cargo tambien pasa al otro local
    if ((await client.query(`SELECT to_regclass('cc_movimientos') AS t`)).rows[0].t) await client.query('UPDATE cc_movimientos SET local_id = $1 WHERE venta_id = $2', [nuevo, venta.id]);
    let quien = null;
    try { quien = (await client.query('SELECT nombre FROM usuarios WHERE id = $1', [u.id])).rows[0]?.nombre || null; } catch (e) {}
    const registro = { fecha: new Date().toISOString(), usuario_id: u.id || null, usuario: quien || u.email || null, de: antes, a: nuevo };
    await client.query(`UPDATE ventas SET local_id = $1, cambios_local = COALESCE(cambios_local, '[]'::jsonb) || $2::jsonb WHERE id = $3`, [nuevo, JSON.stringify([registro]), venta.id]);
    await client.query('COMMIT');
    res.json({ ok: true, local_id: nuevo, productos: items.filter(it => it.producto_id).length, movimientos_caja: caja.rowCount, movimientos_efectivo: efectivo.rowCount });
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (x) {}
    console.error('[ventas] cambiar local:', e.message);
    res.status(500).json({ error: 'No se pudo cambiar el local. No se cambió nada.' });
  } finally { client.release(); }
};

// ---- Cambiar un producto de una preventa del local (ej: no llegó, o llegó en otro tono) ----
// Se reemplaza el producto (la reserva pasa al nuevo) y el total se ajusta por la diferencia de precio, sin tocar los
// descuentos del ticket. Si el nuevo sale más, lo que falta se cobra al entregar (como cualquier saldo de preventa).
// Si sale menos, el cliente queda con saldo a favor: se resuelve con resolverFavorPreventa (crédito o devolución).
const puedeAjustarPreventa = async (u) => {
  if (u.rol === 'jefe' || u.rol === 'admin' || u.rol === 'administrativo' || Number(u.rol_id) === 1) return true;
  try { return (await pool.query(`SELECT 1 FROM permisos_usuario WHERE usuario_id = $1 AND permiso IN ('inventario.editar', 'ventas.editar')`, [u.id])).rows.length > 0; } catch (e) { return false; }
};
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const nombreUsuario = async (client, u) => { try { return (await client.query('SELECT nombre FROM usuarios WHERE id = $1', [u.id])).rows[0]?.nombre || u.email || null; } catch (e) { return u.email || null; } };

const cambiarItemPreventa = async (req, res) => {
  const u = req.usuario || {};
  if (!(await puedeAjustarPreventa(u))) return res.status(403).json({ error: 'No tenés permiso para cambiar productos de una preventa' });
  const b = req.body || {};
  const itemId = parseInt(b.item_id), prodId = parseInt(b.producto_id), cant = Math.max(1, Math.min(99, parseInt(b.cantidad) || 1));
  if (!itemId || !prodId) return res.status(400).json({ error: 'Elegí el producto nuevo' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('ALTER TABLE ventas ADD COLUMN IF NOT EXISTS preventa_ajustes JSONB');
    const venta = (await client.query('SELECT to_jsonb(v) AS j FROM ventas v WHERE id = $1 FOR UPDATE', [req.params.id])).rows[0]?.j;
    if (!venta) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'No se encontró la preventa' }); }
    if (venta.es_preventa !== true || venta.estado_pago !== 'reservado' || venta.anulada === true) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Solo se puede cambiar un producto de una preventa que todavía no se entregó' }); }
    const it = (await client.query('SELECT * FROM venta_items WHERE id = $1 AND venta_id = $2', [itemId, venta.id])).rows[0];
    if (!it || !it.producto_id) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'No se encontró ese producto en la preventa' }); }
    const prod = (await client.query('SELECT id, nombre, precio FROM productos WHERE id = $1 AND COALESCE(activo, TRUE)', [prodId])).rows[0];
    if (!prod) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'No se encontró el producto nuevo' }); }
    let varId = null, varValor = null;
    if (b.variante_id) {
      const v = (await client.query('SELECT id, valor FROM producto_variantes WHERE id = $1 AND producto_id = $2', [parseInt(b.variante_id), prod.id])).rows[0];
      if (!v) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Elegí una variante válida' }); }
      varId = v.id; varValor = v.valor;
    }
    const precio = b.precio_unitario !== undefined && b.precio_unitario !== null && b.precio_unitario !== '' ? r2(b.precio_unitario) : r2(prod.precio);
    if (!(precio >= 0)) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Revisá el precio' }); }
    // La reserva pasa del producto viejo al nuevo (en el local de la preventa)
    const col = Number(venta.preventa_local) === 2 ? 'reservado_ush' : 'reservado_rg';
    await client.query(`UPDATE productos SET ${col} = GREATEST(COALESCE(${col}, 0) - $1, 0) WHERE id = $2`, [it.cantidad, it.producto_id]);
    await client.query(`UPDATE productos SET ${col} = COALESCE(${col}, 0) + $1 WHERE id = $2`, [cant, prod.id]);
    const antes = r2(parseFloat(it.precio_unitario) * it.cantidad), despues = r2(precio * cant);
    await client.query('UPDATE venta_items SET producto_id = $1, variante_id = $2, variante_valor = $3, cantidad = $4, precio_unitario = $5, subtotal = $6 WHERE id = $7',
      [prod.id, varId, varValor, cant, precio, despues, it.id]);
    const total = r2(Math.max(0, parseFloat(venta.total) + despues - antes));
    const subtotal = r2(Math.max(0, parseFloat(venta.subtotal || venta.total) + despues - antes));
    const pagado = r2((parseFloat(venta.monto_sena) || 0) + (parseFloat(venta.monto_gift_card) || 0));
    const nombreViejo = (await client.query('SELECT nombre FROM productos WHERE id = $1', [it.producto_id])).rows[0]?.nombre || 'Producto';
    const registro = { tipo: 'cambio', fecha: new Date().toISOString(), usuario_id: u.id || null, usuario: await nombreUsuario(client, u),
      de: it.cantidad + 'x ' + nombreViejo, a: cant + 'x ' + prod.nombre + (varValor ? ' (' + varValor + ')' : ''), total_antes: parseFloat(venta.total), total_despues: total, diferencia: r2(despues - antes) };
    await client.query(`UPDATE ventas SET total = $1, subtotal = $2, preventa_ajustes = COALESCE(preventa_ajustes, '[]'::jsonb) || $3::jsonb WHERE id = $4`,
      [total, subtotal, JSON.stringify([registro]), venta.id]);
    await client.query('COMMIT');
    res.json({ ok: true, total, pagado, diferencia: registro.diferencia, falta: r2(Math.max(0, total - pagado)), a_favor: r2(Math.max(0, pagado - total)), producto: prod.nombre });
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (x) {}
    console.error('[preventa] cambiar producto:', e.message);
    res.status(500).json({ error: 'No se pudo cambiar el producto. No se cambió nada.' });
  } finally { client.release(); }
};

// Saldo a favor de una preventa (pagó más de lo que vale ahora): crédito para usar después (gift card) o devolución
const resolverFavorPreventa = async (req, res) => {
  const u = req.usuario || {};
  if (!(await puedeAjustarPreventa(u))) return res.status(403).json({ error: 'No tenés permiso' });
  const accion = (req.body || {}).accion;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const venta = (await client.query('SELECT to_jsonb(v) AS j FROM ventas v WHERE id = $1 FOR UPDATE', [req.params.id])).rows[0]?.j;
    if (!venta || venta.es_preventa !== true || venta.estado_pago !== 'reservado' || venta.anulada === true) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'No se encontró la preventa' }); }
    const sena = parseFloat(venta.monto_sena) || 0, pagado = r2(sena + (parseFloat(venta.monto_gift_card) || 0));
    const favor = r2(pagado - parseFloat(venta.total));
    if (favor < 0.5) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Esta preventa no tiene saldo a favor del cliente' }); }
    if (favor > sena + 0.005) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'El saldo a favor sale de una gift card: resolvelo desde Gift Cards' }); }
    const local = Number(venta.preventa_local || venta.local_id) === 2 ? 2 : 1, ref = venta.numero_factura || ('#' + venta.id);
    const quien = await nombreUsuario(client, u);
    let gc = null;
    if (accion === 'credito') {
      const letras = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
      let codigo = null;
      for (let i = 0; i < 12 && !codigo; i++) {
        const c = 'GIFT-' + Array.from(require('crypto').randomBytes(6), x => letras[x % letras.length]).join('');
        if (!(await client.query('SELECT 1 FROM gift_cards WHERE codigo = $1', [c])).rows.length) codigo = c;
      }
      let cli = null;
      if (venta.cliente_id) cli = (await client.query('SELECT nombre, telefono FROM clientes WHERE id = $1', [venta.cliente_id])).rows[0] || null;
      gc = (await client.query(`INSERT INTO gift_cards (codigo, monto_inicial, saldo, beneficiario_nombre, beneficiario_telefono, cliente_id, estado, local_id, emitida_por, venta_origen_id, venta_origen_numero, mensaje)
        VALUES ($1, $2, $2, $3, $4, $5, 'activa', $6, $7, $8, $9, $10) RETURNING id, codigo`,
        [codigo, favor, (cli && cli.nombre) || venta.nombre_preventa || 'Cliente', (cli && cli.telefono) || null, venta.cliente_id || null, local, u.id || null, venta.id, ref, 'Crédito a favor por cambio en la preventa ' + ref])).rows[0];
      await client.query(`INSERT INTO gift_card_movimientos (gift_card_id, tipo, importe, saldo_resultante, usuario_id) VALUES ($1, 'emision', $2, $2, $3)`, [gc.id, favor, u.id || null]);
      // Como los demás créditos por cambio: no es plata nueva (importe 0 en la caja)
      await client.query(`INSERT INTO movimientos_caja (concepto, tipo, importe, referencia, local_id) VALUES ($1, 'I', 0, $2, $3)`,
        ['Gift Card ' + codigo + ' (credito por cambio, preventa ' + ref + ')', codigo, local]);
    } else if (accion === 'devolver') {
      await client.query(`INSERT INTO movimientos_caja (concepto, tipo, importe, referencia, local_id) VALUES ($1, 'E', $2, $3, $4)`,
        ['Devolucion de diferencia en efectivo (preventa ' + ref + ')', favor, ref, local]);
    } else { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Elegí crédito o devolución' }); }
    // Lo pagado queda igual al total: al entregar no hay nada más que cobrar ni devolver
    const registro = { tipo: accion === 'credito' ? 'credito' : 'devolucion', fecha: new Date().toISOString(), usuario_id: u.id || null, usuario: quien, importe: favor, gc_codigo: gc ? gc.codigo : null };
    await client.query(`UPDATE ventas SET monto_sena = $1, preventa_ajustes = COALESCE(preventa_ajustes, '[]'::jsonb) || $2::jsonb WHERE id = $3`,
      [r2(sena - favor), JSON.stringify([registro]), venta.id]);
    await client.query('COMMIT');
    res.json({ ok: true, importe: favor, gc_codigo: gc ? gc.codigo : null });
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (x) {}
    console.error('[preventa] saldo a favor:', e.message);
    res.status(500).json({ error: 'No se pudo registrar. No se cambió nada.' });
  } finally { client.release(); }
};

module.exports = { getAll, getById, create, update, confirmarEntrega, corregirPrecioPreventa, cambiarLocalVenta, cambiarItemPreventa, resolverFavorPreventa, getResumenHoy, getResumenMes, crearOnline, eliminarOnline, editarOnline, acreditarEfectivoEnCaja, getProductosVendidosDia };