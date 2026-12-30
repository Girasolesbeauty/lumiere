const crypto = require('crypto');
const cuponesLib = require('./cupones');
const pool = require('../config/database');
const negocios = require('./negocios');
const { porNegocio, schemaActual, negocioActual } = require('./contexto');

// Tienda web del negocio: configuracion, productos publicados y pedidos.
// El stock de lo pedido se APARTA en el momento (se descuenta del local), asi no se vende dos
// veces en el mostrador; si el pedido se cancela o vence sin pagar, vuelve. Cuando el cliente
// retira o se entrega, el pedido se cobra en el Punto de Venta (ahi vuelve el stock un instante
// y la venta lo descuenta como cualquier otra), asi factura y entra a la caja como siempre.
// Estados: pendiente_pago -> confirmado -> preparado -> en_caja -> entregado; o cancelado.

const C = 'lumiere_central';
// Las tablas se crean una sola vez aunque lleguen varios pedidos juntos (al abrir la tienda se
// piden datos y productos a la vez, y dos CREATE TABLE simultaneos chocan en Postgres)
let centralLista = null;
function asegurarCentral() {
  if (!centralLista) centralLista = (async () => {
    await negocios.asegurarCentral();
    await negocios.baseQuery(`CREATE TABLE IF NOT EXISTS ${C}.tiendas (
      slug TEXT PRIMARY KEY,
      negocio_id INT NOT NULL UNIQUE,
      creado_en TIMESTAMP NOT NULL DEFAULT NOW())`);
    // Dominio propio de la tienda (ej: girasolesbeauty.com.ar): entrando por ahi se ve la tienda
    await negocios.baseQuery(`ALTER TABLE ${C}.tiendas ADD COLUMN IF NOT EXISTS dominio TEXT`);
    await negocios.baseQuery(`CREATE UNIQUE INDEX IF NOT EXISTS tiendas_dominio ON ${C}.tiendas (dominio) WHERE dominio IS NOT NULL`);
  })().catch((e) => { centralLista = null; throw e; });
  return centralLista;
}

const listo = porNegocio(null);
function asegurar() {
  if (!listo.get()) {
    const p = crearTablas().catch((e) => { listo.set(null); throw e; });
    listo.set(p);
  }
  return listo.get();
}
async function crearTablas() {
  await pool.query(`CREATE TABLE IF NOT EXISTS tienda_config (
    id INT PRIMARY KEY DEFAULT 1,
    activo BOOLEAN NOT NULL DEFAULT FALSE,
    slug TEXT,
    titulo TEXT,
    mensaje TEXT,
    color TEXT,
    whatsapp TEXT,
    retiro_activo BOOLEAN NOT NULL DEFAULT TRUE,
    retiro_locales INT[],
    envio_activo BOOLEAN NOT NULL DEFAULT FALSE,
    envio_zonas JSONB NOT NULL DEFAULT '[]',
    envio_gratis_desde NUMERIC(14,2),
    envio_local INT NOT NULL DEFAULT 1,
    pago_mp BOOLEAN NOT NULL DEFAULT TRUE,
    pago_transferencia BOOLEAN NOT NULL DEFAULT TRUE,
    transferencia_datos TEXT,
    pago_retiro BOOLEAN NOT NULL DEFAULT TRUE,
    horas_reserva INT NOT NULL DEFAULT 24)`);
  await pool.query(`INSERT INTO tienda_config (id) VALUES (1) ON CONFLICT (id) DO NOTHING`);
  await pool.query(`CREATE TABLE IF NOT EXISTS tienda_productos (
    producto_id INT PRIMARY KEY,
    publicado BOOLEAN NOT NULL DEFAULT FALSE,
    descripcion TEXT,
    orden INT NOT NULL DEFAULT 0)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS tienda_pedidos (
    id SERIAL PRIMARY KEY,
    codigo TEXT NOT NULL UNIQUE,
    cliente_id INT,
    nombre TEXT NOT NULL,
    telefono TEXT,
    email TEXT,
    entrega TEXT NOT NULL,
    local_id INT NOT NULL DEFAULT 1,
    direccion TEXT,
    zona TEXT,
    costo_envio NUMERIC(14,2) NOT NULL DEFAULT 0,
    pago TEXT NOT NULL,
    pagado BOOLEAN NOT NULL DEFAULT FALSE,
    pago_ref TEXT,
    mp_link TEXT,
    subtotal NUMERIC(14,2) NOT NULL DEFAULT 0,
    total NUMERIC(14,2) NOT NULL DEFAULT 0,
    nota TEXT,
    estado TEXT NOT NULL DEFAULT 'pendiente_pago',
    stock_apartado BOOLEAN NOT NULL DEFAULT TRUE,
    venta_id INT,
    vence_en TIMESTAMP,
    motivo TEXT,
    creado_en TIMESTAMP NOT NULL DEFAULT NOW(),
    actualizado_en TIMESTAMP NOT NULL DEFAULT NOW())`);
  await pool.query(`CREATE TABLE IF NOT EXISTS tienda_pedido_items (
    id SERIAL PRIMARY KEY,
    pedido_id INT NOT NULL,
    producto_id INT NOT NULL,
    variante_id INT,
    nombre TEXT NOT NULL,
    variante_valor TEXT,
    cantidad INT NOT NULL,
    precio NUMERIC(14,2) NOT NULL)`);
  // Diseño de la tienda: frases de la tira de arriba, productos destacados (van al banner) y videos
  await pool.query(`ALTER TABLE tienda_config ADD COLUMN IF NOT EXISTS anuncios TEXT`);
  await pool.query(`ALTER TABLE tienda_config ADD COLUMN IF NOT EXISTS logo TEXT`); // si no hay, se usa el logo del negocio
  // El descuento por forma de pago se suma (o no) a un cupón o al regalo de amiga
  await pool.query(`ALTER TABLE tienda_config ADD COLUMN IF NOT EXISTS descuento_pago_con_cupon BOOLEAN NOT NULL DEFAULT TRUE`);
  // Los últimos logos e íconos que se usaron, para volver a uno anterior (ej. después de uno de Halloween)
  await pool.query(`ALTER TABLE tienda_config ADD COLUMN IF NOT EXISTS logos_previos JSONB NOT NULL DEFAULT '[]'`);
  await pool.query(`ALTER TABLE tienda_config ADD COLUMN IF NOT EXISTS iconos_previos JSONB NOT NULL DEFAULT '[]'`);
  // Portada armada a mano: orden del banner, filas con nombre propio y sectores del menu
  await pool.query(`ALTER TABLE tienda_config ADD COLUMN IF NOT EXISTS banner JSONB NOT NULL DEFAULT '[]'`);
  await pool.query(`ALTER TABLE tienda_config ADD COLUMN IF NOT EXISTS filas JSONB NOT NULL DEFAULT '[]'`);
  await pool.query(`ALTER TABLE tienda_config ADD COLUMN IF NOT EXISTS sectores JSONB NOT NULL DEFAULT '[]'`);
  // Banners con imagen propia (arriba de todo), cada uno con a donde lleva
  await pool.query(`ALTER TABLE tienda_config ADD COLUMN IF NOT EXISTS banners_img JSONB NOT NULL DEFAULT '[]'`);
  await pool.query(`ALTER TABLE tienda_config ADD COLUMN IF NOT EXISTS redes JSONB NOT NULL DEFAULT '{}'`); // instagram, tiktok, facebook
  // Sector de videos: reels de Instagram (por link), videos de YouTube o subidos, con los productos que aparecen
  await pool.query(`ALTER TABLE tienda_config ADD COLUMN IF NOT EXISTS reels_titulo TEXT`);
  // Ruleta de premios para compras grandes: { activo, minimo, premios: [{ id, texto, tipo, valor, chance }] }
  await pool.query(`ALTER TABLE tienda_config ADD COLUMN IF NOT EXISTS ruleta JSONB`);
  // Icono de la tienda para el acceso directo del celular y la pestaña del navegador (imagen cuadrada)
  await pool.query(`ALTER TABLE tienda_config ADD COLUMN IF NOT EXISTS icono TEXT`);
  // Mensajes de WhatsApp editables (carrito sin terminar, aviso de reposicion): { carrito, aviso }
  await pool.query(`ALTER TABLE tienda_config ADD COLUMN IF NOT EXISTS mensajes JSONB`);
  // Favoritos de los clientes con cuenta, pedidos de "avisame cuando llegue" y carritos sin terminar
  await pool.query(`CREATE TABLE IF NOT EXISTS tienda_favoritos (cliente_id INT NOT NULL, producto_id INT NOT NULL, creado_en TIMESTAMP NOT NULL DEFAULT NOW(), PRIMARY KEY (cliente_id, producto_id))`);
  await pool.query(`CREATE TABLE IF NOT EXISTS tienda_avisos (id SERIAL PRIMARY KEY, producto_id INT NOT NULL, cliente_id INT, nombre TEXT NOT NULL, telefono TEXT NOT NULL,
    local_id INT NOT NULL DEFAULT 1, creado_en TIMESTAMP NOT NULL DEFAULT NOW(), avisado_en TIMESTAMP)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS tienda_carritos (cliente_id INT PRIMARY KEY, items JSONB NOT NULL, subtotal NUMERIC(14,2) NOT NULL DEFAULT 0, local_id INT,
    actualizado_en TIMESTAMP NOT NULL DEFAULT NOW(), recordado_en TIMESTAMP)`);
  // Reseñas: solo de quien compro el producto; se publican cuando la tienda las aprueba (pendiente/aprobada/rechazada)
  await pool.query(`CREATE TABLE IF NOT EXISTS tienda_resenas (id SERIAL PRIMARY KEY, producto_id INT NOT NULL, cliente_id INT NOT NULL, estrellas SMALLINT NOT NULL,
    texto TEXT NOT NULL, foto BYTEA, foto_tipo TEXT, estado TEXT NOT NULL DEFAULT 'pendiente', creado_en TIMESTAMP NOT NULL DEFAULT NOW(), revisado_en TIMESTAMP,
    UNIQUE (producto_id, cliente_id))`);
  // Cuando se acredito el pago online (Mercado Pago o transferencia confirmada): ese dia cuenta en el cierre de caja.
  // Los pagados que siguen abiertos toman la fecha aproximada (los ya entregados no: se contaron con su venta).
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS pagado_en TIMESTAMP`);
  await pool.query(`UPDATE tienda_pedidos SET pagado_en = CASE WHEN pago = 'mp' THEN creado_en ELSE actualizado_en END
    WHERE pagado AND pagado_en IS NULL AND pago IN ('mp', 'transferencia', 'gocuotas') AND estado NOT IN ('entregado', 'cancelado')`);
  // Descuento por forma de pago: { mp, gocuotas, transferencia, retiro } en % (ej: 10% con transferencia)
  await pool.query(`ALTER TABLE tienda_config ADD COLUMN IF NOT EXISTS descuentos_pago JSONB`);
  // Descuento por forma de pago propio de los kits y combos (ej: 25% en transferencia); el resto usa descuentos_pago
  await pool.query(`ALTER TABLE tienda_config ADD COLUMN IF NOT EXISTS descuentos_pago_kits JSONB`);
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS descuento_pago NUMERIC(14,2) NOT NULL DEFAULT 0`);
  // Promociones de Lumiere que valen en la tienda (ver promosTienda)
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS descuento_promo NUMERIC(14,2) NOT NULL DEFAULT 0`);
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS promos TEXT`);
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS descuento_pago_pct NUMERIC(5,2)`);
  // Ofertas del dia y combos (ver ofertasDe); descuento de combos de cada pedido
  await pool.query(`ALTER TABLE tienda_config ADD COLUMN IF NOT EXISTS ofertas JSONB`);
  // Rutinas armadas por el local (ver rutinasDe)
  await pool.query(`ALTER TABLE tienda_config ADD COLUMN IF NOT EXISTS rutinas JSONB`);
  // Misiones con puntos extra (ver lib/misiones.js)
  await pool.query(`ALTER TABLE tienda_config ADD COLUMN IF NOT EXISTS misiones JSONB`);
  // Invita a una amiga: codigo de cada cliente, descuento de la amiga en su primera compra y puntos para la que invito
  await pool.query(`ALTER TABLE tienda_config ADD COLUMN IF NOT EXISTS referidos JSONB`);
  await pool.query(`ALTER TABLE clientes ADD COLUMN IF NOT EXISTS codigo_amiga TEXT`);
  // Perfil de piel que el cliente guarda en su cuenta (o con el test de rutina): { piel, nec: [] }
  await pool.query(`ALTER TABLE clientes ADD COLUMN IF NOT EXISTS perfil_piel JSONB`);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS clientes_codigo_amiga_idx ON clientes (UPPER(codigo_amiga)) WHERE codigo_amiga IS NOT NULL`);
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS amiga_de INT`);
  // Puntos extra por comprar online ciertos dias (ej. domingos): el pedido guarda la promesa al comprar
  // (x2, x3) y los puntos extra se suman al entregarlo (una sola vez)
  await pool.query(`ALTER TABLE tienda_config ADD COLUMN IF NOT EXISTS puntos_dia JSONB NOT NULL DEFAULT '{}'`);
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS puntos_mult INT`);
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS puntos_extra_dados INT`);
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS descuento_amiga NUMERIC(14,2) NOT NULL DEFAULT 0`);
  await pool.query(`CREATE TABLE IF NOT EXISTS tienda_referidos (id SERIAL PRIMARY KEY, referente_id INT NOT NULL, referida_cliente_id INT, pedido_id INT NOT NULL UNIQUE, puntos INT NOT NULL DEFAULT 0, creado_en TIMESTAMP NOT NULL DEFAULT NOW())`);
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS descuento_combo NUMERIC(14,2) NOT NULL DEFAULT 0`);
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS combos TEXT`);
  // GoCuotas (cuotas sin interes con debito) como forma de pago de la tienda
  await pool.query(`ALTER TABLE tienda_config ADD COLUMN IF NOT EXISTS pago_gocuotas BOOLEAN NOT NULL DEFAULT FALSE`);
  // GoCuotas solo en compras desde este monto (productos, sin el envio); null = en todas
  await pool.query(`ALTER TABLE tienda_config ADD COLUMN IF NOT EXISTS gocuotas_minimo NUMERIC`);
  // Puntos por dejar reseña: { activo, puntos, extra_foto }. Se suman una sola vez, cuando se publica.
  await pool.query(`ALTER TABLE tienda_config ADD COLUMN IF NOT EXISTS resenas_puntos JSONB`);
  await pool.query(`ALTER TABLE tienda_resenas ADD COLUMN IF NOT EXISTS puntos_dados INT NOT NULL DEFAULT 0`);
  // Cuando se le pidio la reseña por WhatsApp a un cliente por sus compras del local
  await pool.query(`CREATE TABLE IF NOT EXISTS tienda_resenas_pedidas (cliente_id INT PRIMARY KEY, pedido_en TIMESTAMP NOT NULL DEFAULT NOW())`);
  // Cuando se le pidio la reseña por WhatsApp a quien retiro el pedido
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS resena_pedida_en TIMESTAMP`);
  // Preventa: productos que vienen en camino (orden de ingreso). { activo, titulo, incluir_no_publicados }
  await pool.query(`ALTER TABLE tienda_config ADD COLUMN IF NOT EXISTS preventa JSONB`);
  // Item de un pedido comprado en preventa: reserva sobre lo que esta en camino (reservado_rg/ush,
  // igual que la preventa de la caja) hasta que llega y se marca "Llegó la preventa"
  await pool.query(`ALTER TABLE tienda_pedido_items ADD COLUMN IF NOT EXISTS preventa BOOLEAN NOT NULL DEFAULT FALSE`);
  // "Paga al retirar" tambien vence (antes no): a los abiertos sin vencimiento se les da el plazo desde ahora
  // (menos los que esperan una preventa: vencen recien cuando llega)
  await pool.query(`UPDATE tienda_pedidos SET vence_en = NOW() + make_interval(hours => COALESCE((SELECT horas_reserva FROM tienda_config WHERE id = 1), 24))
    WHERE pago = 'retiro' AND estado IN ('confirmado', 'preparado') AND vence_en IS NULL
      AND NOT EXISTS (SELECT 1 FROM tienda_pedido_items i WHERE i.pedido_id = tienda_pedidos.id AND i.preventa)`).catch(() => {});
  // Un giro por pedido. El cupon ganado nace apagado y se activa cuando el pedido se entrega.
  await pool.query(`CREATE TABLE IF NOT EXISTS tienda_ruleta (
    pedido_id INT PRIMARY KEY,
    premio_id TEXT NOT NULL,
    texto TEXT NOT NULL,
    tipo TEXT NOT NULL,
    valor NUMERIC(6,2) NOT NULL DEFAULT 0,
    cupon TEXT,
    creado_en TIMESTAMP NOT NULL DEFAULT NOW())`);
  // Codigo de descuento usado en el pedido (cupon de Lumiere, por ejemplo un premio de puntos)
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS cupon TEXT`);
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS cupon_tipo TEXT`);
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS cupon_valor NUMERIC(14,2)`);
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS descuento NUMERIC(14,2) NOT NULL DEFAULT 0`);
  await pool.query(`CREATE TABLE IF NOT EXISTS tienda_reels (
    id SERIAL PRIMARY KEY,
    titulo TEXT,
    tipo TEXT NOT NULL,
    codigo TEXT,
    mime TEXT,
    datos BYTEA,
    productos INT[] NOT NULL DEFAULT '{}',
    orden INT NOT NULL DEFAULT 0,
    creado_en TIMESTAMP NOT NULL DEFAULT NOW())`);
  await pool.query(`CREATE TABLE IF NOT EXISTS tienda_banner_imagenes (
    id SERIAL PRIMARY KEY,
    tipo TEXT NOT NULL,
    datos BYTEA NOT NULL,
    creado_en TIMESTAMP NOT NULL DEFAULT NOW())`);
  // Sector automatico "Nuevamente en stock": productos que estaban agotados en un local y volvieron
  await pool.query(`ALTER TABLE tienda_config ADD COLUMN IF NOT EXISTS reingreso_activo BOOLEAN NOT NULL DEFAULT FALSE`);
  await pool.query(`ALTER TABLE tienda_config ADD COLUMN IF NOT EXISTS reingreso_dias INT NOT NULL DEFAULT 14`);
  await pool.query(`ALTER TABLE tienda_config ADD COLUMN IF NOT EXISTS reingreso_nombre TEXT`);
  await pool.query(`CREATE TABLE IF NOT EXISTS tienda_reingresos (
    id SERIAL PRIMARY KEY,
    producto_id INT NOT NULL,
    local_id INT NOT NULL,
    fecha TIMESTAMP NOT NULL DEFAULT NOW())`);
  await pool.query(`CREATE INDEX IF NOT EXISTS tienda_reingresos_prod ON tienda_reingresos (producto_id, local_id, fecha)`);
  await prepararReingresos();
  await pool.query(`ALTER TABLE tienda_productos ADD COLUMN IF NOT EXISTS destacado BOOLEAN NOT NULL DEFAULT FALSE`);
  await pool.query(`ALTER TABLE tienda_productos ADD COLUMN IF NOT EXISTS video_url TEXT`);
  // Segmentos elegidos a mano (tipo de producto, tipo de piel, necesidad). Lo que no esta, se detecta solo.
  await pool.query(`ALTER TABLE tienda_productos ADD COLUMN IF NOT EXISTS etiquetas JSONB`);
  // Fotos extra de un producto (la portada es la de producto_imagenes, la misma del Punto de Venta)
  await pool.query(`CREATE TABLE IF NOT EXISTS tienda_fotos (
    id SERIAL PRIMARY KEY,
    producto_id INT NOT NULL,
    imagen TEXT NOT NULL,
    orden INT NOT NULL DEFAULT 0,
    creado_en TIMESTAMP NOT NULL DEFAULT NOW())`);
  await pool.query(`CREATE INDEX IF NOT EXISTS tienda_fotos_producto ON tienda_fotos (producto_id, orden)`);
  // Calendario de Adviento: álbum de sellos (una por día, solo el mismo día), premios por constancia y estrellas fugaces
  await pool.query(`CREATE TABLE IF NOT EXISTS tienda_adv_sellos (cliente_id INT NOT NULL, anio INT NOT NULL, dia INT NOT NULL,
    creado_en TIMESTAMP NOT NULL DEFAULT NOW(), PRIMARY KEY (cliente_id, anio, dia))`);
  await pool.query(`CREATE TABLE IF NOT EXISTS tienda_adv_hitos (cliente_id INT NOT NULL, anio INT NOT NULL, dias INT NOT NULL, puntos INT NOT NULL DEFAULT 0,
    creado_en TIMESTAMP NOT NULL DEFAULT NOW(), PRIMARY KEY (cliente_id, anio, dias))`);
  await pool.query(`CREATE TABLE IF NOT EXISTS tienda_adv_estrellas (cliente_id INT NOT NULL, fecha DATE NOT NULL, puntos INT NOT NULL DEFAULT 0,
    PRIMARY KEY (cliente_id, fecha))`);
  await pool.query(`CREATE TABLE IF NOT EXISTS tienda_videos (
    producto_id INT PRIMARY KEY,
    tipo TEXT NOT NULL,
    datos BYTEA NOT NULL,
    actualizado_en TIMESTAMP NOT NULL DEFAULT NOW())`);
  // Sector "¿Querés hacer un regalo?": gift cards online y armador de regalos (ver regalosDe)
  await pool.query(`ALTER TABLE tienda_config ADD COLUMN IF NOT EXISTS regalos JSONB`);
  // Cambios de productos que se le hicieron a un pedido desde Lumiere (el cliente cambio uno por otro)
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS cambios JSONB`);
  // Si el pedido ya estaba pagado online y despues cambio el total: monto_online es lo que se pago online (el total
  // de antes) y pagos_extra lo que se cobro o devolvio aparte [{fecha, tipo: cobro|devolucion|credito, medio_pago_id, nombre, importe (+ cobrado / - devuelto), gc_codigo}]
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS monto_online NUMERIC(14,2)`);
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS pagos_extra JSONB`);
  // "No mostrar como nuevo": lo saca de Novedades (y de la etiqueta NUEVO) aunque se haya cargado hace menos de 30 dias
  await pool.query(`ALTER TABLE tienda_productos ADD COLUMN IF NOT EXISTS no_nuevo BOOLEAN NOT NULL DEFAULT FALSE`);
  // Numero de pedido corrido: el que ven y escriben los clientes (Pedido N° 18001). Arranca en 18001 en Girasoles y en 1001
  // en los demas negocios. El codigo al azar queda solo para el link del pedido, asi nadie ve pedidos ajenos probando numeros.
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS numero INT`);
  const desdeNro = Number((negocioActual() || {}).id) === 1 ? 18001 : 1001;
  await pool.query(`CREATE SEQUENCE IF NOT EXISTS tienda_pedidos_numero_seq START ${desdeNro}`);
  if ((await pool.query(`SELECT 1 FROM tienda_pedidos WHERE numero IS NULL LIMIT 1`)).rows.length) {
    await pool.query(`UPDATE tienda_pedidos t SET numero = o.n FROM (
        SELECT id, (SELECT COALESCE(MAX(numero), $1 - 1) FROM tienda_pedidos) + ROW_NUMBER() OVER (ORDER BY id) AS n FROM tienda_pedidos WHERE numero IS NULL) o
      WHERE t.id = o.id`, [desdeNro]);
    await pool.query(`SELECT setval('tienda_pedidos_numero_seq', (SELECT MAX(numero) FROM tienda_pedidos))`);
  }
  await pool.query(`ALTER TABLE tienda_pedidos ALTER COLUMN numero SET DEFAULT nextval('tienda_pedidos_numero_seq')`);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS tienda_pedidos_numero ON tienda_pedidos (numero)`);
  // Pagina de links para la bio de Instagram: WhatsApp, horarios y ubicacion de cada local (ver linksDe)
  await pool.query(`ALTER TABLE tienda_config ADD COLUMN IF NOT EXISTS links JSONB`);
  // Muestras gratis: en compras desde cierto monto el cliente elige una (ver muestrasDe); el pedido guarda cual
  await pool.query(`ALTER TABLE tienda_config ADD COLUMN IF NOT EXISTS muestras JSONB`);
  // Regalo de cumpleaños: cupon personal que aparece en la cuenta del cliente (ver regaloCumple)
  await pool.query(`ALTER TABLE tienda_config ADD COLUMN IF NOT EXISTS cumple JSONB`);
  // Legales: link del QR de Data Fiscal (ARCA), textos de las politicas y si se muestra "hecha con Lumiere" (ver legalesDe)
  await pool.query(`ALTER TABLE tienda_config ADD COLUMN IF NOT EXISTS legales JSONB`);
  // Modo Cyber Monday: la tienda se viste de Cyber entre dos fechas (o con el link privado de vista previa)
  await pool.query(`ALTER TABLE tienda_config ADD COLUMN IF NOT EXISTS cyber JSONB`);
  // Halloween: config (como el Cyber) y lo que ganó cada cliente en "¿Dulce o truco?" (una vez por temporada)
  await pool.query(`ALTER TABLE tienda_config ADD COLUMN IF NOT EXISTS halloween JSONB`);
  // Calendario de Adviento (1 al 25 de diciembre): una sorpresa por día
  await pool.query(`ALTER TABLE tienda_config ADD COLUMN IF NOT EXISTS adviento JSONB`);
  await pool.query(`CREATE TABLE IF NOT EXISTS tienda_halloween (id SERIAL PRIMARY KEY, cliente_id INT NOT NULL, temporada TEXT NOT NULL,
    premio_id TEXT, texto TEXT, tipo TEXT, valor NUMERIC NOT NULL DEFAULT 0, cupon TEXT, creado_en TIMESTAMP NOT NULL DEFAULT NOW())`);
  // Más de una calabaza por cliente: una extra por cada compra online y por cada amiga que crea su cuenta con su link
  await pool.query(`ALTER TABLE tienda_halloween DROP CONSTRAINT IF EXISTS tienda_halloween_cliente_id_temporada_key`);
  await pool.query(`CREATE INDEX IF NOT EXISTS tienda_halloween_cliente_idx ON tienda_halloween (cliente_id, temporada)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS tienda_hw_amigas (id SERIAL PRIMARY KEY, temporada TEXT NOT NULL, referente_id INT NOT NULL,
    invitada_id INT NOT NULL, creado_en TIMESTAMP NOT NULL DEFAULT NOW(), UNIQUE (temporada, invitada_id))`);
  // Premio "regalo con tu compra": qué regalo y en qué pedido se usó (se libera si ese pedido se cancela)
  await pool.query(`ALTER TABLE tienda_halloween ADD COLUMN IF NOT EXISTS regalo TEXT`);
  await pool.query(`ALTER TABLE tienda_halloween ADD COLUMN IF NOT EXISTS pedido_id INT`);
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS hw_regalo TEXT`);
  // El cupón del pedido es "solo contado": al retirar se cobra en efectivo, débito, transferencia o crédito en 1 cuota
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS cupon_contado BOOLEAN NOT NULL DEFAULT FALSE`);
  // Códigos de Halloween juntados en el pedido (además de "cupon"): solo con transferencia o efectivo
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS cupones_extra TEXT[]`);
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS cupon_efectivo BOOLEAN NOT NULL DEFAULT FALSE`);
  // Boton de arrepentimiento (Res. 424/2020): cada pedido de cancelacion con su codigo
  await pool.query(`CREATE TABLE IF NOT EXISTS tienda_arrepentimientos (
    id SERIAL PRIMARY KEY, codigo TEXT UNIQUE NOT NULL, nombre TEXT NOT NULL, contacto TEXT NOT NULL, pedido TEXT, motivo TEXT,
    estado TEXT NOT NULL DEFAULT 'pendiente', creado_en TIMESTAMP NOT NULL DEFAULT NOW(), resuelto_en TIMESTAMP)`);
  // Retiro express: listo en N minutos en el horario que pone la tienda (el pedido guarda los minutos prometidos)
  await pool.query(`ALTER TABLE tienda_config ADD COLUMN IF NOT EXISTS express JSONB`);
  // Packs: llevando N o mas de una marca (o de ciertos productos), X% en todos (ver packsDe)
  await pool.query(`ALTER TABLE tienda_config ADD COLUMN IF NOT EXISTS packs JSONB`);
  // Horas para pagar con Mercado Pago o GoCuotas antes de que el pedido venza (antes eran 2 fijas)
  await pool.query(`ALTER TABLE tienda_config ADD COLUMN IF NOT EXISTS horas_pago_online INT NOT NULL DEFAULT 24`);
  await pool.query(`ALTER TABLE tienda_config ADD COLUMN IF NOT EXISTS ayuda_pago JSONB`);
  // Mensajes de WhatsApp de los pedidos (pago rechazado, listo, preventa...): los textos que edito el negocio
  await pool.query(`ALTER TABLE tienda_config ADD COLUMN IF NOT EXISTS mensajes_wa JSONB`);
  // Restockearme: "todavía tengo" (y cuánto le queda, opcional) para posponer el aviso y medir cuánto dura cada producto
  await pool.query(`CREATE TABLE IF NOT EXISTS tienda_restock (id SERIAL PRIMARY KEY, cliente_id INT NOT NULL, producto_id INT NOT NULL, dias INT NOT NULL, queda TEXT, posponer_hasta TIMESTAMP, creado_en TIMESTAMP NOT NULL DEFAULT NOW())`);
  // Notas del local en un pedido (lo que el cliente no escribio): [{ id, texto, por, usuario_id, en }]. El cliente no las ve
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS notas_local JSONB`);
  // La clienta pidió cancelar un pedido ya pagado (desde Mi cuenta); el local lo resuelve (cancela o lo deja)
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS pide_cancelar_en TIMESTAMP`);
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS pide_cancelar_motivo TEXT`);
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS pide_cancelar_resuelto TEXT`);
  // Pago rechazado por Mercado Pago o GoCuotas ("mp:<motivo>" / "gc:<estado>") y "ya le escribimos al cliente"
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS pago_rechazo TEXT`);
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS pago_rechazo_en TIMESTAMP`);
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS contactado_en TIMESTAMP`);
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS contactado_por TEXT`);
  // Pedidos que se cayeron (cancelados, vencidos, pago rechazado): quedan en "Para revisar" hasta que alguien del local los mira.
  // cancelado_por: quien lo cancelo desde Lumiere (para que las demas sepan)
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS revisado_en TIMESTAMP`);
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS revisado_por TEXT`);
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS cancelado_por TEXT`);
  // Por que se vencio o se cancelo (lo anota el vendedor despues de hablar con el cliente): motivo de una lista + lo que dijo el cliente
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS venc_motivo TEXT`);
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS venc_nota TEXT`);
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS venc_por TEXT`);
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS venc_en TIMESTAMP`);
  // Turnos de diagnostico de piel: el cliente reserva unos minutos gratis con un vendedor (ver diagnosticoDe).
  // Cuando la atienden, lo que le recomendaron queda en el turno y su tipo de piel en su perfil
  await pool.query(`ALTER TABLE tienda_config ADD COLUMN IF NOT EXISTS diagnostico JSONB`);
  await pool.query(`CREATE TABLE IF NOT EXISTS tienda_turnos (id SERIAL PRIMARY KEY, cliente_id INT, nombre TEXT NOT NULL, telefono TEXT NOT NULL,
    local_id INT NOT NULL, fecha DATE NOT NULL, hora TEXT NOT NULL, piel TEXT, nec JSONB, nota TEXT, estado TEXT NOT NULL DEFAULT 'reservado',
    atendido_por TEXT, resultado TEXT, confirmado_en TIMESTAMP, creado_en TIMESTAMP NOT NULL DEFAULT NOW(), actualizado_en TIMESTAMP)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS tienda_turnos_fecha ON tienda_turnos (fecha, local_id)`);
  // Amigo invisible: una clienta arma un grupo con sus amigas, cada una se suma con el link (solo su nombre) y arma su
  // lista de deseos con productos de la tienda; la que lo armó hace el sorteo y cada una ve a quién le tocó con su link privado
  await pool.query(`ALTER TABLE tienda_config ADD COLUMN IF NOT EXISTS amigo_invisible JSONB`);
  await pool.query(`CREATE TABLE IF NOT EXISTS tienda_amigos (id SERIAL PRIMARY KEY, codigo TEXT NOT NULL UNIQUE, admin_token TEXT NOT NULL, nombre TEXT NOT NULL,
    presupuesto NUMERIC(14,2), fecha DATE, sorteado_en TIMESTAMP, creado_en TIMESTAMP NOT NULL DEFAULT NOW())`);
  await pool.query(`CREATE TABLE IF NOT EXISTS tienda_amigos_part (id SERIAL PRIMARY KEY, grupo_id INT NOT NULL REFERENCES tienda_amigos(id) ON DELETE CASCADE,
    nombre TEXT NOT NULL, token TEXT NOT NULL UNIQUE, deseos INT[] NOT NULL DEFAULT '{}', nota TEXT, asignado_id INT, organiza BOOLEAN NOT NULL DEFAULT FALSE,
    visto_en TIMESTAMP, creado_en TIMESTAMP NOT NULL DEFAULT NOW())`);
  await pool.query(`CREATE INDEX IF NOT EXISTS tienda_amigos_part_grupo ON tienda_amigos_part (grupo_id)`);
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS express_min INT`);
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS muestra TEXT`);
  // Regalo del Calendario de Adviento que le toca a este pedido ("Día 12: neceser de regalo")
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS adviento_regalo TEXT`);
  // Pedido de gift card: tipo = 'giftcard', sin productos. Cuando se acredita el pago se emite la gift card
  // en Lumiere (la misma tabla de Gift Cards del Punto de Venta) y gc_codigo queda con su codigo.
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS tipo TEXT`);
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS gc_para TEXT`);
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS gc_para_tel TEXT`);
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS gc_mensaje TEXT`);
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS gc_codigo TEXT`);
  // Mensaje de la gift card online (el link para abrir el regalo lo muestra)
  await pool.query(`ALTER TABLE gift_cards ADD COLUMN IF NOT EXISTS mensaje TEXT`).catch(() => {});
  // Diseño elegido de la gift card (ej: navidad-1, navidad-2, navidad-3)
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS gc_diseno TEXT`);
  await pool.query(`ALTER TABLE gift_cards ADD COLUMN IF NOT EXISTS diseno TEXT`).catch(() => {});
  // Fecha estimada de ingreso de las ordenes (se muestra en los productos en preventa)
  await pool.query(`ALTER TABLE ordenes_ingreso ADD COLUMN IF NOT EXISTS fecha_estimada DATE`).catch(() => {});
  // Gift card usada para pagar un pedido de la tienda: el saldo se descuenta al hacer el pedido (gc_mov_id es ese
  // movimiento de canje) y vuelve si el pedido se cancela. En la caja se registra como pagado con gift card, sin volver a descontar.
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS gc_usado_id INT`);
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS gc_usado_codigo TEXT`);
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS gc_usado_monto NUMERIC(14,2) NOT NULL DEFAULT 0`);
  await pool.query(`ALTER TABLE tienda_pedidos ADD COLUMN IF NOT EXISTS gc_mov_id INT`);
  await pool.query(`UPDATE gift_cards g SET mensaje = tp.gc_mensaje FROM tienda_pedidos tp WHERE tp.gc_codigo = g.codigo AND g.mensaje IS NULL AND tp.gc_mensaje IS NOT NULL`).catch(() => {});
}

// Link para abrir una gift card online (?regalo=CODIGO.FIRMA): solo con la firma se ve el regalo
const firmaRegalo = (codigo) => crypto.createHmac('sha256', String(process.env.JWT_SECRET || 'lumiere')).update('regalo:' + schemaActual() + ':' + String(codigo || '').toUpperCase()).digest('hex').slice(0, 16);
const firmaRegaloOk = (codigo, f) => { const a = Buffer.from(firmaRegalo(codigo)), b = Buffer.from(String(f || '')); return a.length === b.length && crypto.timingSafeEqual(a, b); };

// ---------- Regalos ----------
// { activo, giftcards, montos, libre, minimo, maximo, armador, presupuestos, tema, titulo, texto }
// tema 'auto': se viste solo para la fecha que se viene (Dia de la Madre, del Padre, Navidad, San Valentin)
const TEMAS_REGALO = ['auto', 'general', 'madre', 'padre', 'navidad', 'enamorados'];
// Diseños de gift card que puede elegir quien la compra
const GC_DISENOS = ['navidad-1', 'navidad-2', 'navidad-3'];
// Oferta del dia (un producto a precio especial hasta una fecha y hora) y combos (varios productos juntos a un precio)
// Invita a una amiga: { activo, pct (descuento de la amiga en su 1ra compra), puntos (para la que invito, cuando se entrega) }
function referidosDe(c) {
  const r = (c && c.referidos) || {};
  const pct = Math.round(num(r.pct)), pts = Math.round(num(r.puntos));
  return { activo: r.activo !== false, pct: pct >= 1 && pct <= 50 ? pct : 10, puntos: pts >= 0 && pts <= 100000 && r.puntos !== undefined && r.puntos !== null && r.puntos !== '' ? pts : 500 };
}
const soloDig = (x) => String(x || '').replace(/\D/g, '').slice(-8);
// Codigo para invitar de un cliente (se crea la primera vez: "SABRINA-4K7Q")
async function codigoAmiga(db, clienteId) {
  const c = (await db.query('SELECT nombre, codigo_amiga FROM clientes WHERE id = $1', [clienteId])).rows[0];
  if (!c) return null;
  if (c.codigo_amiga) return c.codigo_amiga;
  const base = (String(c.nombre || '').normalize('NFD').replace(/[^a-zA-Z ]/g, '').trim().split(/\s+/)[0] || 'AMIGA').toUpperCase().slice(0, 8);
  for (let i = 0; i < 8; i++) {
    const cod = base + '-' + crypto.randomBytes(3).toString('hex').toUpperCase().slice(0, 4);
    const r = await db.query('UPDATE clientes SET codigo_amiga = $1 WHERE id = $2 AND codigo_amiga IS NULL AND NOT EXISTS (SELECT 1 FROM clientes WHERE UPPER(codigo_amiga) = $1) RETURNING codigo_amiga', [cod, clienteId]).catch(() => ({ rows: [] }));
    if (r.rows.length) return r.rows[0].codigo_amiga;
    const ya = (await db.query('SELECT codigo_amiga FROM clientes WHERE id = $1', [clienteId])).rows[0];
    if (ya && ya.codigo_amiga) return ya.codigo_amiga;
  }
  return null;
}
// ¿Puede usar el regalo de la amiga? Tiene que ser su primera compra (ni pedidos web ni compras en el local) y no su propio codigo
async function amigaParaUsar(db, c, codigo, telefono, clienteId) {
  const cfg = referidosDe(c);
  if (!cfg.activo) return { error: 'El regalo de amiga no está disponible ahora' };
  const ref = (await db.query('SELECT id, nombre, telefono FROM clientes WHERE UPPER(codigo_amiga) = UPPER($1)', [String(codigo || '').trim().slice(0, 30)])).rows[0];
  if (!ref) return { error: 'Ese link de amiga no es válido' };
  const tel = soloDig(telefono);
  if ((clienteId && ref.id === clienteId) || (tel.length >= 6 && soloDig(ref.telefono) === tel)) return { error: 'Es tu propio link: compartilo con tus amigas 💛' };
  const prev = (await db.query(`SELECT 1 FROM tienda_pedidos WHERE estado <> 'cancelado' AND COALESCE(tipo, '') NOT IN ('giftcard', 'rifa')
      AND (($1::int IS NOT NULL AND cliente_id = $1) OR ($2 <> '' AND RIGHT(regexp_replace(COALESCE(telefono, ''), '\\D', '', 'g'), 8) = $2)) LIMIT 1`, [clienteId || null, tel.length >= 6 ? tel : ''])).rows.length
    || (await db.query(`SELECT 1 FROM ventas v JOIN clientes cl ON cl.id = v.cliente_id WHERE COALESCE(v.anulada, FALSE) = FALSE
      AND (($1::int IS NOT NULL AND cl.id = $1) OR ($2 <> '' AND RIGHT(regexp_replace(COALESCE(cl.telefono, ''), '\\D', '', 'g'), 8) = $2)) LIMIT 1`, [clienteId || null, tel.length >= 6 ? tel : ''])).rows.length;
  if (prev) return { error: 'El regalo de amiga es para la primera compra' };
  return { referente_id: ref.id, nombre: String(ref.nombre || '').trim().split(/\s+/)[0] || 'Tu amiga', pct: cfg.pct };
}
// Puntos extra por dia: { activo, mult: 2|3, dias: [0..6] } (0 = domingo). Por defecto, el doble los domingos.
function puntosDiaDe(c) {
  const x = (c && c.puntos_dia) || {};
  const dias = (Array.isArray(x.dias) ? x.dias : [0]).map(Number).filter(d => d >= 0 && d <= 6);
  return { activo: x.activo === true, mult: [2, 3].includes(Number(x.mult)) ? Number(x.mult) : 2, dias: dias.length ? [...new Set(dias)].sort() : [0] };
}
// Dia de la semana en Argentina (0 = domingo)
const diaSemanaAR = (fecha = new Date()) => ({ Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 })[new Intl.DateTimeFormat('en-US', { timeZone: 'America/Argentina/Buenos_Aires', weekday: 'short' }).format(fecha)];
// Multiplicador de hoy (null si hoy no hay puntos extra)
function multPuntosHoy(c) { const k = puntosDiaDe(c); return k.activo && k.dias.includes(diaSemanaAR()) ? k.mult : null; }
// Al entregar un pedido hecho en un dia de puntos extra: suma lo que falta para llegar al x2 / x3 (los puntos
// comunes, 1 cada $100, los suma la venta). Va al cliente del pedido o, si no tenia cuenta, a la de la venta.
async function premiarPuntosDia(db, pedidoId) {
  const p = (await db.query(`SELECT p.id, p.total, p.puntos_mult, COALESCE(p.cliente_id, v.cliente_id) AS cliente_id
      FROM tienda_pedidos p LEFT JOIN ventas v ON v.id = p.venta_id
     WHERE p.id = $1 AND p.estado = 'entregado' AND p.puntos_mult > 1 AND p.puntos_extra_dados IS NULL AND COALESCE(p.tipo, '') NOT IN ('giftcard', 'rifa')`, [pedidoId])).rows[0];
  if (!p || !p.cliente_id) return null;
  const extra = Math.floor((parseFloat(p.total) || 0) / 100) * (p.puntos_mult - 1);
  const r = await db.query('UPDATE tienda_pedidos SET puntos_extra_dados = $1 WHERE id = $2 AND puntos_extra_dados IS NULL RETURNING id', [extra, p.id]);
  if (r.rows.length && extra > 0) await db.query('UPDATE clientes SET puntos = COALESCE(puntos, 0) + $1 WHERE id = $2', [extra, p.cliente_id]);
  return r.rows.length ? extra : null;
}
// Cuando se entrega el pedido de la amiga, la que invito suma sus puntos (una sola vez por pedido)
async function premiarReferida(db, pedidoId) {
  const p = (await db.query(`SELECT id, amiga_de, cliente_id FROM tienda_pedidos WHERE id = $1 AND estado = 'entregado' AND amiga_de IS NOT NULL`, [pedidoId])).rows[0];
  if (!p) return null;
  const cfg = referidosDe(await leerConfig(db));
  const r = await db.query(`INSERT INTO tienda_referidos (referente_id, referida_cliente_id, pedido_id, puntos) VALUES ($1, $2, $3, $4) ON CONFLICT (pedido_id) DO NOTHING RETURNING id`, [p.amiga_de, p.cliente_id || null, p.id, cfg.puntos]);
  if (r.rows.length && cfg.puntos > 0) await db.query('UPDATE clientes SET puntos = COALESCE(puntos, 0) + $1 WHERE id = $2', [cfg.puntos, p.amiga_de]);
  return r.rows.length ? cfg.puntos : null;
}
// Rutinas recomendadas por el local: [{ id, titulo, autora, piel, texto, video_url, productos: [ids en orden], activo }]
const PIELES_RUT = ['grasa', 'seca', 'mixta', 'sensible', 'normal', 'todo'];
// Video de una rutina: Instagram, TikTok (link largo) o YouTube -> { tipo, codigo } (como los reels)
function videoRutina(url) {
  const u = String(url || '').trim();
  if (!u) return null;
  const ig = reelDeLink(u); if (ig) return { tipo: 'instagram', codigo: ig };
  const tk = /tiktok\.com\/(?:@[^/?#]+\/)?(?:video|v)\/(\d{8,25})/.exec(u); if (tk) return { tipo: 'tiktok', codigo: tk[1] };
  const yt = videoDeLink(u); if (yt && yt.tipo === 'youtube') return { tipo: 'youtube', codigo: yt.id };
  return null;
}
function rutinasDe(c) {
  const l = Array.isArray(c && c.rutinas) ? c.rutinas : [];
  return l.slice(0, 20).map((x, i) => ({
    id: String(x.id || ('r' + Date.now().toString(36) + i)).replace(/[^a-z0-9]/gi, '').slice(0, 20) || 'r' + i,
    titulo: String(x.titulo || '').trim().slice(0, 70) || 'Rutina',
    autora: String(x.autora || '').trim().slice(0, 40),
    piel: PIELES_RUT.includes(x.piel) ? x.piel : '',
    texto: String(x.texto || '').trim().slice(0, 600),
    video_url: String(x.video_url || '').trim().slice(0, 500),
    productos: [...new Set((Array.isArray(x.productos) ? x.productos : []).map(n => parseInt(n)).filter(n => n > 0))].slice(0, 10),
    activo: x.activo !== false,
  })).filter(x => x.productos.length >= 1);
}
function ofertasDe(c) {
  const o = (c && c.ofertas) || {};
  const d = o.dia || {};
  const fecha = (x) => { const t = x ? new Date(x) : null; return t && !isNaN(t) ? t.toISOString() : null; };
  // pagos: con qué formas de pago vale el precio de oferta ([] = con todas). Con las demás se paga el precio normal.
  const pagosDia = [...new Set((Array.isArray(d.pagos) ? d.pagos : []).filter(k => ['mp', 'gocuotas', 'transferencia', 'retiro'].includes(k)))];
  const dia = { activo: !!d.activo, producto_id: parseInt(d.producto_id) || null, precio: Math.max(0, Math.round(num(d.precio))), hasta: fecha(d.hasta), titulo: String(d.titulo || '').trim().slice(0, 60), pagos: pagosDia,
    // acumulable: además del precio de oferta, vale el descuento general de la forma de pago (ej. 10% con transferencia), calculado sobre el precio de lista
    acumulable: d.acumulable === true };
  const combos = (Array.isArray(o.combos) ? o.combos : []).slice(0, 60).map((x, i) => {
    const productos = [...new Set((Array.isArray(x.productos) ? x.productos : []).map(n => parseInt(n)).filter(n => n > 0))].slice(0, 6);
    // Cantidad de cada producto (si no se indica, 1). Ej: un kit de Lumiere con 2 del mismo producto.
    const cantidades = {};
    productos.forEach(id => { const n = Math.round(num(x.cantidades && x.cantidades[id])); if (n > 1) cantidades[id] = Math.min(n, 10); });
    return {
      id: String(x.id || ('c' + Date.now().toString(36) + i)).replace(/[^a-z0-9]/gi, '').slice(0, 20) || 'c' + i,
      nombre: String(x.nombre || '').trim().slice(0, 60) || 'Combo',
      productos, cantidades, kit_id: parseInt(x.kit_id) || null,
      // Foto propia del combo (opcional, se sube como las de los banners); sin foto la tienda arma el collage con las de los productos
      ...(parseInt(x.imagen) > 0 ? { imagen: parseInt(x.imagen) } : {}),
      precio: Math.max(0, Math.round(num(x.precio))), activo: x.activo !== false,
      // % propio del combo por forma de pago (ej. 20% con transferencia): reemplaza al descuento general de kits y combos
      ...(x.pct_pago && typeof x.pct_pago === 'object' && Object.keys(x.pct_pago).some(k => FORMAS_PAGO.includes(k) && num(x.pct_pago[k]) > 0)
        ? { pct_pago: Object.fromEntries(Object.entries(x.pct_pago).filter(([k, v]) => FORMAS_PAGO.includes(k) && num(v) > 0).map(([k, v]) => [k, Math.min(90, Math.round(num(v)))])) } : {}),
      // Cuotas sin interés que se anuncian en el combo (las da Mercado Pago); 0 = no se anuncian
      ...(parseInt(x.cuotas) > 1 ? { cuotas: Math.min(24, parseInt(x.cuotas)) } : {}),
      // Precio especial con una forma de pago (ej. el combo del Cyber con transferencia): reemplaza al precio del combo con ese pago
      ...(x.precios_pago && typeof x.precios_pago === 'object' && Object.keys(x.precios_pago).some(k => FORMAS_PAGO.includes(k) && num(x.precios_pago[k]) > 0)
        ? { precios_pago: Object.fromEntries(Object.entries(x.precios_pago).filter(([k, v]) => FORMAS_PAGO.includes(k) && num(v) > 0).map(([k, v]) => [k, Math.round(num(v))])) } : {}),
      // Combo de un evento (ej. Cyber Monday): solo vale entre esas fechas (hora argentina)
      ...(/^\d{4}-\d{2}-\d{2}$/.test(x.desde || '') && /^\d{4}-\d{2}-\d{2}$/.test(x.hasta || '') ? { desde: x.desde, hasta: x.hasta } : {}),
    };
  }).filter(x => x.productos.reduce((s, id) => s + (x.cantidades[id] || 1), 0) >= 2);
  return { dia, combos };
}
// Combo activo y (si tiene fechas) dentro de ellas
function comboVigente(x) {
  if (!x || !x.activo) return false;
  if (!x.desde) return true;
  const hoy = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });
  return x.desde <= hoy && hoy <= x.hasta;
}
// El precio de la oferta del día vale con esta forma de pago (sin pago elegido todavía: sí, se muestra el de oferta)
const diaValeCon = (dia, pago) => !!dia && (!pago || pago === 'giftcard' || !(dia.pagos || []).length || dia.pagos.includes(pago));
function ofertaDiaActiva(c, ahora = new Date()) {
  const { dia } = ofertasDe(c);
  return dia.activo && dia.producto_id && dia.precio > 0 && dia.hasta && new Date(dia.hasta) > ahora ? dia : null;
}
// Descuento por combos de un carrito: cada combo completo descuenta (suma de precios - precio del combo).
// lineas: [{ producto_id, cantidad, precio, preventa }]. Un mismo producto no se usa en dos combos.
// Con pago: si el combo tiene precio especial para esa forma de pago, se usa ese. Los combos de un evento (Cyber…) ya traen
// su descuento por forma de pago, así que no suman el descuento general por forma de pago (sin_pago)
// % de los combos de un evento (promos tipo combo de Lumiere, ej. Cyber) con transferencia o efectivo, por productos del combo.
// Sirve para los combos de la tienda que se crearon sin su precio por forma de pago.
const claveCombo = (ids) => [...(ids || [])].map(Number).sort((a, b) => a - b).join(',');
async function pctPagoCombos(db = pool) {
  try {
    const r = await db.query(`SELECT productos_ids, medio_pago_tipo, valor FROM promociones WHERE tipo = 'combo' AND activo AND local_id IS NULL AND medio_pago_tipo IN ('transferencia', 'efectivo')
      AND (fecha_inicio IS NULL OR fecha_inicio <= (NOW() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date) AND (fecha_fin IS NULL OR fecha_fin >= (NOW() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date)`);
    const m = {};
    r.rows.forEach(x => { const k = claveCombo(x.productos_ids), t = x.medio_pago_tipo === 'efectivo' ? 'retiro' : 'transferencia'; m[k] = m[k] || {}; m[k][t] = Math.max(m[k][t] || 0, Math.min(90, num(x.valor))); });
    return m;
  } catch (e) { return {}; }
}
function descuentoCombos(c, lineas, pago = null, pctPago = null) {
  const queda = new Map(), precio = new Map();
  lineas.filter(l => !l.preventa).forEach(l => { queda.set(l.producto_id, (queda.get(l.producto_id) || 0) + l.cantidad); if (!precio.has(l.producto_id)) precio.set(l.producto_id, num(l.precio)); });
  let total = 0; const usados = []; const enCombos = {};
  // Precio del combo: el especial si se cargó (nunca más que la suma); sin precio (0) = precio de lista.
  // Un combo a precio de lista igual cuenta como combo (para el descuento de kits por forma de pago).
  ofertasDe(c).combos.filter(comboVigente).forEach(x => {
    const cant = (id) => (x.cantidades && x.cantidades[id]) || 1;
    const veces = Math.min(...x.productos.map(id => Math.floor((queda.get(id) || 0) / cant(id))));
    if (!(veces > 0)) return;
    const suma = x.productos.reduce((s, id) => s + (precio.get(id) || 0) * cant(id), 0);
    const pctP = pago && x.pct_pago ? x.pct_pago[pago] || 0 : pago && x.desde && pctPago && pctPago[claveCombo(x.productos)] ? pctPago[claveCombo(x.productos)][pago] || 0 : 0;
    const conPago = pago && x.precios_pago && x.precios_pago[pago] > 0 ? x.precios_pago[pago] : pctP > 0 ? Math.round(suma * (1 - pctP / 100)) : 0;
    const precioCombo = Math.min(suma, ...[x.precio, conPago].filter(v => v > 0));
    const ahorro = Math.max(0, suma - precioCombo);
    x.productos.forEach(id => { queda.set(id, queda.get(id) - veces * cant(id)); enCombos[id] = (enCombos[id] || 0) + veces * cant(id); });
    total += ahorro * veces; usados.push({ id: x.id, nombre: x.nombre, veces, ahorro: ahorro * veces, monto: precioCombo * veces, sin_pago: !!(x.desde && x.hasta) || !!x.pct_pago });
  });
  return { descuento: Math.round(total * 100) / 100, combos: usados, enCombos };
}
function regalosDe(c) {
  const r = (c && c.regalos) || {};
  const ent = (x, d, max) => { const n = Math.round(Number(x)); return Number.isFinite(n) && n > 0 ? Math.min(n, max) : d; };
  const lista = (x, d) => { const l = [...new Set((Array.isArray(x) ? x : []).map(n => Math.round(Number(n))).filter(n => n >= 1000 && n <= 5000000))].sort((a, b) => a - b).slice(0, 8); return l.length ? l : d; };
  const minimo = ent(r.minimo, 5000, 5000000);
  return {
    // en_inicio: la franja grande en la portada (el boton del menu depende solo de activo)
    activo: r.activo !== false, en_inicio: r.en_inicio !== false, giftcards: r.giftcards !== false, armador: r.armador !== false, libre: r.libre !== false,
    montos: lista(r.montos, [10000, 20000, 30000, 50000, 100000]), minimo, maximo: Math.max(minimo, ent(r.maximo, 500000, 5000000)),
    presupuestos: lista(r.presupuestos, [20000, 35000, 50000, 100000, 200000, 300000]),
    tema: TEMAS_REGALO.includes(r.tema) ? r.tema : 'auto',
    titulo: String(r.titulo || '').trim().slice(0, 80), texto: String(r.texto || '').trim().slice(0, 200),
  };
}
// Pagina de links para Instagram (/links): por local, si se muestra, su WhatsApp, sus horarios (un renglon por dia
// o franja) y el link de Google Maps (si no hay, se busca la direccion); y hasta 6 botones extra
const linkWeb = (x) => { const u = String(x || '').trim().slice(0, 400); return /^https:\/\/[^\s<>"]+$/i.test(u) ? u : ''; };
function linksDe(c) {
  const l = (c && c.links) || {};
  const locales = {};
  for (const [id, x] of Object.entries(l.locales && typeof l.locales === 'object' ? l.locales : {})) {
    if (!/^\d+$/.test(id) || !x || typeof x !== 'object') continue;
    // WhatsApp en formato internacional de Argentina (549 + area + numero): sin el 0 del area; si falta el 54 se agrega
    let wa = String(x.whatsapp || '').replace(/\D/g, '').replace(/^0+/, '');
    if (wa && !wa.startsWith('54')) wa = '549' + wa; else if (/^54[1-8]\d{9}$/.test(wa)) wa = '549' + wa.slice(2);
    locales[id] = {
      mostrar: x.mostrar !== false, whatsapp: wa.length >= 8 && wa.length <= 15 ? wa : '',
      horarios: String(x.horarios || '').split('\n').map(r => r.trim().slice(0, 80)).filter(Boolean).slice(0, 8).join('\n'),
      mapa: linkWeb(x.mapa),
    };
  }
  const extras = (Array.isArray(l.extras) ? l.extras : []).map(x => ({ texto: String((x && x.texto) || '').trim().slice(0, 60), url: linkWeb(x && x.url) })).filter(x => x.texto && x.url).slice(0, 6);
  return { texto: String(l.texto || '').trim().slice(0, 200), locales, extras };
}
// Muestras gratis: desde un monto de productos el cliente elige una de la lista. Cada local tiene sus envases
// (se descuenta uno por pedido y vuelve si se cancela) y cada muestra dice en que locales hay tester de ese producto.
// Las listas viejas (solo texto) valen para todos los locales.
function muestrasDe(c) {
  const m = (c && c.muestras) || {};
  const envases = {};
  for (const [id, v] of Object.entries(m.envases && typeof m.envases === 'object' ? m.envases : {})) {
    if (/^\d+$/.test(id) && v !== '' && v !== null && v !== undefined) envases[id] = Math.max(0, Math.min(99999, parseInt(v) || 0));
  }
  const vistos = new Set();
  const opciones = (Array.isArray(m.opciones) ? m.opciones : []).map(x => {
    const o = typeof x === 'string' ? { nombre: x } : (x && typeof x === 'object' ? x : {});
    return { nombre: String(o.nombre || '').trim().slice(0, 80), producto_id: parseInt(o.producto_id) || null,
      locales: Array.isArray(o.locales) ? [...new Set(o.locales.map(Number).filter(n => Number.isInteger(n) && n > 0))] : null };
  }).filter(o => o.nombre && !vistos.has(o.nombre) && vistos.add(o.nombre)).slice(0, 12);
  return { activo: !!m.activo, desde: Math.max(0, Math.round(num(m.desde))), envases, opciones };
}
// Retiro express: minutos y franjas horarias (hora argentina). Cada franja tiene sus dias (1 = lunes ... 7 = domingo)
// y su local (0 = todos): asi entra el horario cortado (mañana y tarde) o un sabado distinto. Lo viejo (un solo
// horario desde/hasta con sus dias) queda como una franja.
const horaOk = (h, def) => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(h || '')) ? String(h) : def;
function expressDe(c) {
  const k = (c && c.express) || {};
  const lista = Array.isArray(k.franjas) ? k.franjas : [{ desde: k.desde, hasta: k.hasta, dias: k.dias }];
  const franjas = lista.map(f => ({
    desde: horaOk(f && f.desde, '10:00'), hasta: horaOk(f && f.hasta, '19:30'), local: [1, 2].includes(Number(f && f.local)) ? Number(f.local) : 0,
    dias: [...new Set((Array.isArray(f && f.dias) ? f.dias : [1, 2, 3, 4, 5, 6]).map(Number).filter(d => d >= 1 && d <= 7))].sort(),
  })).slice(0, 8);
  return { activo: !!k.activo, minutos: Math.max(10, Math.min(240, parseInt(k.minutos) || 30)), franjas };
}
// Diagnostico de piel: turnos de N minutos en las franjas que pone la tienda (mismo formato que el retiro express),
// con cupo por horario (cuantas vendedores pueden atender a la vez) y hasta cuantos dias para adelante se puede reservar
const TITULO_DIAG = 'Diagnóstico de piel gratis';
const TEXTO_DIAG = 'Reservá unos minutos con una de nuestras chicas: te mira la piel, te arma la rutina y te explica cómo usar cada producto.';
// Amigo invisible en la tienda. Sin configurar: prendido en el negocio original y apagado en los demás
function amigoDe(c) {
  const k = (c && c.amigo_invisible) || {};
  const n = require('./contexto').negocioActual();
  const original = !n || !n.id || Number(n.id) === 1;
  return { activo: k.activo === undefined ? original : !!k.activo, titulo: String(k.titulo || '').trim().slice(0, 60) || 'Amigo invisible',
    texto: String(k.texto || '').trim().slice(0, 300) || 'Armá el amigo invisible con tus amigas: cada una arma su lista de deseos y el sorteo es secreto. ¡Nadie se queda sin saber qué regalar!' };
}
function diagnosticoDe(c) {
  const k = (c && c.diagnostico) || {};
  const franjas = (Array.isArray(k.franjas) ? k.franjas : [{}]).map(f => ({
    desde: horaOk(f && f.desde, '10:00'), hasta: horaOk(f && f.hasta, '19:00'), local: [1, 2].includes(Number(f && f.local)) ? Number(f.local) : 0,
    dias: [...new Set((Array.isArray(f && f.dias) ? f.dias : [1, 2, 3, 4, 5, 6]).map(Number).filter(d => d >= 1 && d <= 7))].sort(),
  })).slice(0, 8);
  return { activo: !!k.activo, minutos: Math.max(10, Math.min(60, parseInt(k.minutos) || 20)), cupo: Math.max(1, Math.min(5, parseInt(k.cupo) || 1)),
    dias: Math.max(1, Math.min(30, parseInt(k.dias) || 14)), titulo: String(k.titulo || '').trim().slice(0, 60) || TITULO_DIAG,
    texto: String(k.texto || '').trim().slice(0, 300) || TEXTO_DIAG, franjas };
}
// Horarios libres de un local para los proximos dias: [{ fecha: 'AAAA-MM-DD', dia: 1..7, horas: ['10:00', ...] }].
// Hoy solo desde dentro de una hora; un horario se llena con `cupo` turnos que no esten cancelados ni ausentes
async function horariosDiagnostico(db, k, localId) {
  if (!k.activo) return [];
  const franjas = k.franjas.filter(f => !f.local || f.local === Number(localId));
  if (!franjas.length) return [];
  const ar = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Argentina/Buenos_Aires' }));
  const ahora = ar.getHours() * 60 + ar.getMinutes(), hoy = Date.UTC(ar.getFullYear(), ar.getMonth(), ar.getDate());
  const aMin = (h) => { const [a, b] = h.split(':').map(Number); return a * 60 + b; };
  const aHora = (m) => String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
  const fechaDe = (i) => new Date(hoy + i * 864e5).toISOString().slice(0, 10);
  const ocupados = new Map((await db.query(`SELECT to_char(fecha, 'YYYY-MM-DD') || ' ' || hora AS k, COUNT(*)::int AS n FROM tienda_turnos
    WHERE local_id = $1 AND fecha >= $2::date AND estado NOT IN ('cancelado', 'ausente') GROUP BY 1`, [Number(localId), fechaDe(0)])).rows.map(r => [r.k, r.n]));
  const dias = [];
  for (let i = 0; i < k.dias; i++) {
    const fecha = fechaDe(i), dia = new Date(hoy + i * 864e5).getUTCDay() || 7;
    const horas = new Set();
    for (const f of franjas) {
      if (!f.dias.includes(dia)) continue;
      for (let m = aMin(f.desde); m + k.minutos <= aMin(f.hasta); m += k.minutos) {
        if (i === 0 && m < ahora + 60) continue;
        if ((ocupados.get(fecha + ' ' + aHora(m)) || 0) < k.cupo) horas.add(aHora(m));
      }
    }
    if (horas.size) dias.push({ fecha, dia, horas: [...horas].sort() });
  }
  return dias;
}
// Si ahora se puede prometer en ese local (o en alguno): dentro de una franja y con tiempo de prepararlo antes de que cierre
function expressAbierto(k, localId) {
  if (!k.activo) return false;
  const ar = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Argentina/Buenos_Aires' }));
  const dia = ar.getDay() || 7, min = ar.getHours() * 60 + ar.getMinutes();
  const aMin = (h) => { const [a, b] = h.split(':').map(Number); return a * 60 + b; };
  return k.franjas.some(f => (!localId || !f.local || f.local === Number(localId)) && f.dias.includes(dia) && min >= aMin(f.desde) && min + k.minutos <= aMin(f.hasta));
}
// Hora en que tiene que estar listo: corre desde que se hizo (paga al retirar) o desde que se confirmo el pago
function listoExpress(p) {
  if (!p || !p.express_min) return null;
  const base = p.pago === 'retiro' ? p.creado_en : p.pagado ? (p.pagado_en || p.creado_en) : null;
  return base ? new Date(new Date(base).getTime() + p.express_min * 60000) : null;
}
// Regalo de cumpleaños: % o monto, desde unos dias antes hasta unos dias despues del cumple, con compra minima opcional
// Modo Cyber de la tienda: { activo, desde, hasta (fecha y hora de Argentina 'AAAA-MM-DDTHH:MM'), textos, token }
// "activo" es "programado": se ve solo entre desde y hasta. El token es para el link privado de vista previa.
const fechaHoraOk = (x) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(String(x || ''));
const txtC = (x, d, max) => { const t = String(x === undefined || x === null ? d : x).trim().slice(0, max); return t; };
// "¿No te salió el pago?": otras opciones cuando el pago online no sale (pagar en el local, con sus cuotas, o por teléfono)
function ayudaPagoDe(c) {
  const a = (c && c.ayuda_pago) || {};
  return {
    activo: a.activo !== false,
    cuotas_local: String(a.cuotas_local || '').trim().slice(0, 140),
    local: a.local !== false,
    telefono: a.telefono !== false,
  };
}
function cyberDe(c) {
  const k = (c && c.cyber) || {};
  return {
    activo: k.activo === true,
    // Nombre del evento (Cyber Monday, Black Friday, Hot Sale…): sale en la barra, el botón del menú y el diseño de la tienda
    nombre: txtC(k.nombre, 'Cyber Monday', 30),
    desde: fechaHoraOk(k.desde) ? k.desde : '2026-10-31T00:00', hasta: fechaHoraOk(k.hasta) ? k.hasta : '2026-11-04T23:59',
    ceja: txtC(k.ceja, 'Cyber Monday · 31 de octubre al 4 de noviembre', 80), titulo: txtC(k.titulo, 'Hasta 50% OFF', 40),
    subtitulo: txtC(k.subtitulo, 'En skincare, maquillaje y fragancias. Además, cuotas sin interés.', 160),
    boton: txtC(k.boton, 'Ver todas las ofertas', 30),
    chips: (Array.isArray(k.chips) ? k.chips : ['6 cuotas sin interés', 'Combos', 'Retiro gratis']).map(x => String(x || '').trim().slice(0, 30)).filter(Boolean).slice(0, 4),
    // Marcas que van primero en las ofertas y en los combos del Cyber (ej. la marca que se quiere empujar)
    marcas_primero: [...new Set((Array.isArray(k.marcas_primero) ? k.marcas_primero : []).map(x => String(x || '').trim().slice(0, 60)).filter(Boolean))].slice(0, 5),
    // Cuenta regresiva (en la barra y en la portada) y el bloque grande en la página de inicio. Sin portada, el evento se ve
    // como una fila de productos en el inicio y su sector en el menú (ej. una Oferta Navideña tranquila, sin apuro)
    contador: k.contador !== false, portada: k.portada !== false,
    token: /^[a-z0-9]{16,40}$/.test(String(k.token || '')) ? k.token : '',
  };
}
// Hora de Argentina (UTC-3) a milisegundos
const msAR = (fh) => Date.parse(fh + ':00-03:00');
const cyberVigente = (k, ahora = Date.now()) => !!k.activo && ahora >= msAR(k.desde) && ahora <= msAR(k.hasta) + 59999;
// Halloween en la tienda: diseño negro y naranja entre desde y hasta, el juego "¿Dulce o truco?" (una vez por cliente,
// con su cuenta: gana un cupón personal, puntos o "truco") y el sector "Tu look de Halloween" (disfraz + después de la fiesta)
const HALLOWEEN_PREMIOS = [
  { id: 'off5', texto: '5% OFF', tipo: 'cupon', valor: 5, chance: 35 },
  { id: 'p200', texto: '200 puntos', tipo: 'puntos', valor: 200, chance: 28 },
  { id: 'truco', texto: '¡Truco!', tipo: 'nada', valor: 0, chance: 20 },
  { id: 'off10', texto: '10% OFF', tipo: 'cupon', valor: 10, chance: 12 },
  { id: 'p500', texto: '500 puntos', tipo: 'puntos', valor: 500, chance: 5 },
];
function halloweenDe(c) {
  const k = (c && c.halloween) || {};
  const ids = (x) => [...new Set((Array.isArray(x) ? x : []).map(n => parseInt(n)).filter(n => n > 0))].slice(0, 60);
  const vistos = new Set();
  const premios = (Array.isArray(k.premios) && k.premios.length >= 2 ? k.premios : HALLOWEEN_PREMIOS).slice(0, 8).map((x, i) => {
    // regalo: un regalo con la próxima compra online (valor = compra mínima, 0 = cualquier compra)
    const tipo = ['cupon', 'puntos', 'regalo', 'nada'].includes(x && x.tipo) ? x.tipo : 'nada';
    let id = /^[a-z0-9]{1,16}$/.test(String(x && x.id || '')) ? String(x.id) : 'h' + i;
    while (vistos.has(id)) id += 'x';
    vistos.add(id);
    return { id, tipo, texto: String(x && x.texto || '').trim().slice(0, 24) || (tipo === 'nada' ? '¡Truco!' : tipo === 'puntos' ? 'Puntos' : tipo === 'regalo' ? 'Un regalo' : 'Descuento'),
      valor: tipo === 'cupon' ? Math.min(50, Math.max(1, Math.round(num(x.valor)) || 5)) : tipo === 'puntos' ? Math.min(100000, Math.max(1, Math.round(num(x.valor)) || 100)) : tipo === 'regalo' ? Math.min(1e9, Math.max(0, Math.round(num(x.valor)))) : 0,
      regalo: tipo === 'regalo' ? String(x && x.regalo || '').trim().slice(0, 80) : '',
      // Cupón "solo contado": vale pagando con transferencia, efectivo, débito o crédito en 1 cuota
      contado: tipo === 'cupon' && x.contado === true,
      chance: Math.min(1000, Math.max(0, Math.round(num(x.chance)))) };
  });
  return {
    activo: k.activo === true,
    desde: fechaHoraOk(k.desde) ? k.desde : '2026-10-28T00:00', hasta: fechaHoraOk(k.hasta) ? k.hasta : '2026-10-30T23:59',
    ceja: txtC(k.ceja, 'Noche de brujas · 28 al 30 de octubre', 80), titulo: txtC(k.titulo, '¿Dulce o truco?', 40),
    subtitulo: txtC(k.subtitulo, 'Abrí tu calabaza y ganá un premio. Y armá tu look: para el disfraz y para después de la fiesta.', 160),
    juego: k.juego !== false, premios,
    // Música de fondo en la tienda mientras dura Halloween (arranca cuando el cliente toca algo; se puede apagar)
    musica: k.musica !== false,
    // Tope del descuento al juntar varios códigos de la calabaza en una compra (contando el descuento por forma de pago)
    tope: Math.min(90, Math.max(5, Math.round(num(k.tope)) || 30)),
    disfraz: ids(k.disfraz), despues: ids(k.despues),
    token: /^[a-z0-9]{16,40}$/.test(String(k.token || '')) ? k.token : '',
  };
}
const halloweenVigente = cyberVigente;
// Calendario de Adviento: del 1 al 25 de diciembre del año elegido, una ventana por día (Navidad en Nueva York). Cada día: icono, título corto
// (ej: "20% OFF en sérums"), detalle, código opcional y productos para mostrar. Los días que todavía no llegaron
// no se mandan a la tienda (nada de spoilers); con el link privado (token) se ven todos para probar.
// Íconos por defecto de antes (emojis): se cambian por las escenas de Nueva York; un emoji elegido a mano se respeta
const ADV_ICONOS = ['⭐', '☃️', '🧤', '🎄', '🌟', '👢', '🎁', '🦌', '❄️', '🌿', '🎀', '🍪', '🧶', '🍭', '🧦', '🔮', '☕', '🔔', '🎩', '🕯️', '🔔', '🍒', '🎁', '🎄', '🎅'];
// El 1 arranca con Mi pobre angelito (medias) y el árbol del Rockefeller pasa al 23; los días guardados con el orden viejo se corrigen solos
const ADV_ESCENAS = ['medias', 'patines', 'empire', 'taxi', 'bolsas', 'chocolate', 'tortolas', 'cascanueces', 'mitones', 'globo', 'baston', 'carta', 'campana', 'boleto', 'corona', 'farol', 'gorro', 'libertad', 'puente', 'pretzel', 'piano', 'carteles', 'arbol', 'brindis', 'trineo'];
const ADV_TIPOS = ['codigo', 'descuento', 'regalo', 'sorteo', 'mensaje', 'combo'];
const ADV_MEDIOS = ['efectivo', 'transferencia', 'debito', 'credito1', 'cuotas'];
// Bajadas que venían por defecto en diseños anteriores: se cambian por la nueva
const ADV_BAJADAS_VIEJAS = ['Todos los días una sorpresa nueva hasta Navidad. ¡Volvé cada día a abrir tu cajita!', 'Todos los días una sorpresa nueva hasta Navidad. ¡Volvé cada día a prender tu lucecita!'];
// Metas del álbum de sellos que vienen de fábrica: abriendo las 25 ventanas (cada una el día que le toca) suman 2.000 puntos
const ADV_HITOS = [{ dias: 10, puntos: 500 }, { dias: 20, puntos: 700 }, { dias: 25, puntos: 800 }];
function advientoDe(c) {
  const k = (c && c.adviento) || {};
  const anio = Math.min(2100, Math.max(2024, parseInt(k.anio) || 2026));
  const dias = Array.from({ length: 25 }, (_, i) => {
    const x = (Array.isArray(k.dias) ? k.dias : []).find(d => parseInt(d && d.dia) === i + 1) || {};
    return {
      dia: i + 1, icono: !x.icono || x.icono === ADV_ICONOS[i] || (i === 0 && x.icono === 'nyc:arbol') || (i === 22 && x.icono === 'nyc:medias') || (/^nyc:/.test(x.icono) && !ADV_ESCENAS.includes(String(x.icono).slice(4))) ? 'nyc:' + ADV_ESCENAS[i] : String(x.icono).slice(0, 16),
      titulo: String(x.titulo || '').trim().slice(0, 60), detalle: String(x.detalle || '').trim().slice(0, 300),
      codigo: String(x.codigo || '').trim().toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 20),
      // Qué es la sorpresa: codigo (cupón que se crea solo y vale ese día, o hasta Navidad), descuento (% automático en los
      // productos del día, en la tienda y en los locales), regalo (con la compra de ese día; el vendedor lo ve en el pedido),
      // sorteo (entre todas las compras de ese día desde el mínimo se sortea el premio "regalo"; se sortea desde Lumiere) o mensaje
      tipo: ADV_TIPOS.includes(x.tipo) ? x.tipo : (x.codigo ? 'codigo' : 'mensaje'),
      pct: Math.min(90, Math.max(0, parseInt(x.pct) || 0)), minimo: Math.min(1e9, Math.max(0, Math.round(Number(x.minimo) || 0))),
      vale: x.vale === 'navidad' ? 'navidad' : 'dia', uno: x.uno !== false, regalo: String(x.regalo || '').trim().slice(0, 120),
      // Un día de descuento puede sumar además un regalo con la compra (ej. 20% en un producto + una mini muestra)
      con_regalo: x.tipo === 'descuento' && x.con_regalo === true,
      // Día de combo: se muestra un combo de Ofertas y combos (con su foto, su precio y su descuento; no suma otro)
      // Uno o varios combos (combos: [ids]; combo: el primero, para los días guardados con uno solo)
      ...(() => { const ids = x.tipo === 'combo' ? [...new Set([...(Array.isArray(x.combos) ? x.combos : []), x.combo].map(v => String(v || '').replace(/[^a-z0-9]/gi, '').slice(0, 20)).filter(Boolean))].slice(0, 8) : []; return { combos: ids, combo: ids[0] || '' }; })(),
      // Foto del regalo (ej. una muestra de 1 ml que no está cargada como producto): imagen chica en base64
      regalo_foto: /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(String(x.regalo_foto || '')) && String(x.regalo_foto).length < 600000 ? String(x.regalo_foto) : '',
      productos: [...new Set((Array.isArray(x.productos) ? x.productos : []).map(n => parseInt(n)).filter(n => n > 0))].slice(0, 150),
      // Descuento en toda una categoría o en todos los productos de un proveedor (además o en vez de productos sueltos)
      categorias: [...new Set((Array.isArray(x.categorias) ? x.categorias : []).map(c => String(c || '').trim().slice(0, 80)).filter(Boolean))].slice(0, 10),
      proveedores: [...new Set((Array.isArray(x.proveedores) ? x.proveedores : []).map(n => parseInt(n)).filter(n => n > 0))].slice(0, 10),
      // Con qué medios de pago vale el descuento del día (vacío = con todos)
      medios: (() => { const m = ADV_MEDIOS.filter(k => (Array.isArray(x.medios) ? x.medios : []).includes(k)); return m.length === ADV_MEDIOS.length ? [] : m; })(),
    };
  });
  return {
    activo: k.activo === true, anio, musica: k.musica !== false,
    // Álbum de sellos: abriendo la ventana el mismo día se suma un sello; al llegar a N sellos, puntos; y un sorteo al final
    constancia: (() => {
      const q = k.constancia || {}, ent = (x, d, a, b) => { const n = parseInt(x); return Number.isFinite(n) ? Math.min(b, Math.max(a, n)) : d; };
      const hitos = (Array.isArray(q.hitos) ? q.hitos : ADV_HITOS)
        .map(h => ({ dias: ent(h && h.dias, 0, 0, 25), puntos: ent(h && h.puntos, 0, 0, 100000) })).filter(h => h.dias >= 1 && h.puntos > 0)
        .sort((a, b) => a.dias - b.dias).filter((h, i, l) => !i || l[i - 1].dias !== h.dias).slice(0, 4);
      return { activo: q.activo !== false, hitos, sorteo_dias: ent(q.sorteo_dias, 20, 0, 25), sorteo_premio: String(q.sorteo_premio === undefined ? 'Un kit sorpresa de skincare' : q.sorteo_premio).trim().slice(0, 100) };
    })(),
    // Estrella fugaz: tocándola se pide un deseo; con cuenta suma estos puntos (una vez por día)
    estrella_puntos: (() => { const n = parseInt(k.estrella_puntos); return Number.isFinite(n) ? Math.min(1000, Math.max(0, n)) : 20; })(),
    titulo: txtC(k.titulo, 'Calendario de Adviento', 40), bajada: txtC(ADV_BAJADAS_VIEJAS.includes(k.bajada) ? undefined : k.bajada, 'Cada día se enciende una ventana nueva hasta Navidad. Tocá la de hoy y descubrí tu sorpresa.', 160),
    dias, token: /^[a-z0-9]{16,40}$/.test(String(k.token || '')) ? k.token : '',
  };
}
// Lo que falta para que la sorpresa de un día funcione (null = está bien). Los días sin título no se revisan
function advientoFalta(d) {
  if (!d.titulo) return null;
  if (d.tipo === 'codigo' && !d.codigo) return 'escribí el código';
  if ((d.tipo === 'codigo' || d.tipo === 'descuento') && !d.pct) return 'poné el % de descuento';
  if (d.tipo === 'descuento' && !d.productos.length && !d.categorias.length && !d.proveedores.length) return 'elegí los productos, las categorías o los proveedores que tienen el descuento';
  if ((d.tipo === 'regalo' || d.con_regalo) && !d.regalo) return 'escribí cuál es el regalo';
  if (d.tipo === 'sorteo' && !d.regalo) return 'escribí qué se sortea';
  if (d.tipo === 'combo' && !(d.combos || []).length) return 'elegí al menos un combo';
  return null;
}
// El día tiene un regalo con la compra: es un día de regalo, o un descuento que además suma un regalo
const advientoTieneRegalo = (d) => !!(d && d.regalo && (d.tipo === 'regalo' || (d.tipo === 'descuento' && d.con_regalo)));
// Pasa las sorpresas del calendario a Lumiere: cada código es un cupón (vale solo su día, o hasta Navidad, en la tienda y en
// los locales) y cada descuento es una promoción de ese día en los productos elegidos. Con el calendario apagado, todo apagado.
// Devuelve { error } si un código se repite o ya lo usa otro cupón
const ADV_CANAL = 'Calendario de Adviento', ADV_PROMO = 'Calendario de Adviento · día ';
// Filas de promociones de un descuento del día según los medios de pago elegidos (sin elegir = una sola, con todos).
// Igual que el Black Friday: una fila por medio. Débito y crédito son de los locales; en la tienda online el débito o
// crédito en 1 cuota es Mercado Pago en 1 pago, el efectivo es al retirar y la transferencia, transferencia.
function advFilasMedios(medios) {
  const m = new Set(medios || []);
  if (!m.size) return [{ medio: null, sufijo: '', tienda: true, soloTienda: false }];
  const f = [];
  if (m.has('efectivo')) f.push({ medio: 'efectivo', sufijo: ' · efectivo', tienda: true, soloTienda: false });
  if (m.has('transferencia')) f.push({ medio: 'transferencia', sufijo: ' · transferencia', tienda: true, soloTienda: false });
  if (m.has('debito')) f.push({ medio: 'debito', sufijo: ' · débito', tienda: false, soloTienda: false });
  if (m.has('credito1') || m.has('cuotas')) f.push({ medio: 'credito', sufijo: m.has('cuotas') ? ' · crédito' : ' · crédito en 1 pago', tienda: false, soloTienda: false });
  if (m.has('debito') || m.has('credito1')) f.push({ medio: 'mercadopago', sufijo: ' · Mercado Pago en 1 pago', tienda: true, soloTienda: true });
  return f;
}
// Cada día del Calendario de Adviento vale solo su día. Si algo le alargó la fecha (ej. "Extender" de Cyber Monday,
// que prendía otra vez los días pasados hasta el 25), vuelve solo a su día: no hace falta volver a guardar el calendario
async function repararAdviento(db = pool) {
  await db.query(`UPDATE promociones SET fecha_fin = fecha_inicio WHERE nombre LIKE $1 AND fecha_inicio IS NOT NULL AND (fecha_fin IS NULL OR fecha_fin <> fecha_inicio)`, [ADV_PROMO + '%']).catch(() => {});
}
async function sincronizarAdviento(a) {
  await cuponesLib.asegurar();
  const fecha = (d) => a.anio + '-12-' + String(d).padStart(2, '0');
  const codigos = a.dias.filter(d => d.tipo === 'codigo' && d.codigo && d.pct > 0);
  const vistos = new Set();
  for (const d of codigos) { if (vistos.has(d.codigo)) return { error: 'El código ' + d.codigo + ' está en dos días: usá uno distinto para cada día' }; vistos.add(d.codigo); }
  const otros = codigos.length ? (await pool.query(`SELECT UPPER(codigo) AS c FROM cupones WHERE UPPER(codigo) = ANY($1) AND COALESCE(canal, '') <> $2`, [codigos.map(d => d.codigo), ADV_CANAL])).rows : [];
  if (otros.length) return { error: 'El código ' + otros[0].c + ' ya existe en Cupones (es de otra promo): elegí otro para el calendario' };
  const hayPromos = !!(await pool.query(`SELECT to_regclass('promociones') AS t`)).rows[0].t;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Los códigos que ya no están (o todos, con el calendario apagado) se apagan; lo que ya se usó queda registrado
    await client.query(`UPDATE cupones SET activo = FALSE WHERE canal = $1 AND NOT (UPPER(codigo) = ANY($2))`, [ADV_CANAL, a.activo ? codigos.map(d => d.codigo) : []]);
    if (a.activo) for (const d of codigos) {
      const vals = [d.codigo, ('Calendario de Adviento · día ' + d.dia + (d.titulo ? ': ' + d.titulo : '')).slice(0, 200), d.pct,
        d.vale === 'navidad' && d.dia < 25 ? fecha(25) : fecha(d.dia), fecha(d.dia), d.minimo || null, d.uno, ADV_CANAL];
      const up = await client.query(`UPDATE cupones SET descripcion = $2, tipo = '%', valor = $3, fecha_vencimiento = $4, valido_desde = $5, descuento_monto_minimo = $6,
        uno_por_clienta = $7, activo = TRUE WHERE UPPER(codigo) = $1 AND canal = $8`, vals);
      if (!up.rowCount) await client.query(`INSERT INTO cupones (codigo, descripcion, tipo, valor, fecha_vencimiento, valido_desde, descuento_monto_minimo, uno_por_clienta, canal, activo)
        VALUES ($1, $2, '%', $3, $4, $5, $6, $7, $8, TRUE)`, vals);
    }
    // Descuentos del día: se vuelven a armar cada vez que se guarda
    if (hayPromos) {
      await client.query('ALTER TABLE promociones ADD COLUMN IF NOT EXISTS solo_tienda BOOLEAN NOT NULL DEFAULT FALSE');
      await client.query('ALTER TABLE promociones ADD COLUMN IF NOT EXISTS medio_pago_tipo TEXT');
      await client.query(`DELETE FROM promociones WHERE nombre LIKE $1`, [ADV_PROMO + '%']);
      if (a.activo) for (const d of a.dias.filter(d => d.tipo === 'descuento' && d.pct > 0 && (d.productos.length || d.categorias.length || d.proveedores.length))) {
        const nombre = (ADV_PROMO + d.dia + (d.titulo ? ': ' + d.titulo : '')).slice(0, 190);
        // Productos sueltos + todos los de los proveedores elegidos (se arma con los que hay al guardar)
        let ids = [...d.productos];
        if (d.proveedores.length) ids = [...new Set([...ids, ...(await client.query('SELECT id FROM productos WHERE proveedor_id = ANY($1) AND COALESCE(activo, TRUE)', [d.proveedores])).rows.map(x => x.id)])];
        for (const fm of advFilasMedios(d.medios)) {
          if (ids.length) await client.query(`INSERT INTO promociones (nombre, tipo, valor, aplica_a, productos_ids, fecha_inicio, fecha_fin, activo, en_tienda, medio_pago_tipo, solo_tienda)
            VALUES ($1, 'descuento', $2, 'productos', $3, $4, $4, TRUE, $5, $6, $7)`, [(nombre + fm.sufijo).slice(0, 230), d.pct, ids, fecha(d.dia), fm.tienda, fm.medio, fm.soloTienda]);
          // Categorías enteras: el descuento vale para todo lo que tenga esa categoría (también lo que se cargue después)
          if (d.categorias.length) await client.query(`INSERT INTO promociones (nombre, tipo, valor, aplica_a, categorias, fecha_inicio, fecha_fin, activo, en_tienda, medio_pago_tipo, solo_tienda)
            VALUES ($1, 'descuento', $2, 'categorias', $3, $4, $4, TRUE, $5, $6, $7)`, [(nombre + ' (categorías)' + fm.sufijo).slice(0, 230), d.pct, d.categorias, fecha(d.dia), fm.tienda, fm.medio, fm.soloTienda]);
        }
      }
    }
    await client.query('COMMIT');
    return {};
  } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
}
// Para mostrar en la ventana del día: los productos de las categorías y proveedores elegidos (hasta 24) y a qué aplica el descuento
async function advientoAmpliar(dias) {
  for (const d of dias) {
    if (d.bloqueado || !((d.categorias || []).length || (d.proveedores || []).length)) continue;
    const r = await pool.query(`SELECT p.id FROM productos p LEFT JOIN tienda_productos tp ON tp.producto_id = p.id
      WHERE COALESCE(p.activo, TRUE) AND COALESCE(p.precio, 0) > 0 AND COALESCE(tp.publicado, FALSE) AND (p.categoria = ANY($1) OR p.proveedor_id = ANY($2)) ORDER BY p.nombre LIMIT 24`,
      [d.categorias || [], d.proveedores || []]).catch(() => ({ rows: [] }));
    const pv = (d.proveedores || []).length ? (await pool.query('SELECT nombre FROM proveedores WHERE id = ANY($1)', [d.proveedores]).catch(() => ({ rows: [] }))).rows.map(x => x.nombre) : [];
    d.productos = [...new Set([...(d.productos || []), ...r.rows.map(x => x.id)])].slice(0, 36);
    d.alcance = [...(d.categorias || []), ...pv];
  }
  return dias;
}
// Día de hoy en Argentina dentro del calendario (0 = todavía no empezó, 26 = ya terminó)
function advientoHoy(a, ahora = Date.now()) {
  const ar = new Date(ahora - 3 * 3600e3), y = ar.getUTCFullYear(), m = ar.getUTCMonth(), d = ar.getUTCDate();
  if (y < a.anio || (y === a.anio && m < 11)) return 0;
  if (y > a.anio || d > 25) return 26;
  return d;
}
// Legales de la tienda: { data_fiscal: link del QR de ARCA, paginas: { cambios, envios, faq, privacidad }, firma_lumiere }
const PAGINAS_LEGALES = ['cambios', 'envios', 'faq', 'privacidad'];
function legalesDe(c) {
  const l = (c && c.legales) || {};
  const url = String(l.data_fiscal || '').trim().slice(0, 400);
  const paginas = {};
  for (const k of PAGINAS_LEGALES) { const t = String((l.paginas && l.paginas[k]) || '').replace(/\r/g, '').trim().slice(0, 8000); if (t) paginas[k] = t; }
  return { data_fiscal: /^https?:\/\/[^\s<>"]+$/i.test(url) ? url : '', paginas, firma_lumiere: l.firma_lumiere !== false };
}
function cumpleDe(c) {
  const k = (c && c.cumple) || {};
  return { activo: !!k.activo, tipo: k.tipo === '$' ? '$' : '%', valor: Math.max(0, Math.min(k.tipo === '$' ? 9999999 : 100, num(k.valor))),
    antes: Math.max(0, Math.min(30, parseInt(k.antes) || 0)), dias: Math.max(1, Math.min(60, parseInt(k.dias) || 7)), minimo: Math.max(0, Math.round(num(k.minimo))) };
}
// Si hoy el cliente esta en su ventana de cumple, su cupon personal (se crea la primera vez que entra; uno por año)
async function regaloCumple(db, c, clienteId, soloVer) {
  const k = cumpleDe(c);
  if (!k.activo || !k.valor || !clienteId) return null;
  const f = (await db.query(`SELECT to_char(fecha_nacimiento, 'MM-DD') AS md FROM clientes WHERE id = $1 AND fecha_nacimiento IS NOT NULL`, [clienteId])).rows[0];
  if (!f) return null;
  const [mm, dd] = f.md.split('-').map(Number);
  const ar = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Argentina/Buenos_Aires' }));
  const hoy = Date.UTC(ar.getFullYear(), ar.getMonth(), ar.getDate()), DIA = 864e5;
  let anio = null, cumpleT = 0;
  for (const y of [ar.getFullYear() - 1, ar.getFullYear(), ar.getFullYear() + 1]) {
    const t = Date.UTC(y, mm - 1, Math.min(dd, new Date(Date.UTC(y, mm, 0)).getUTCDate())); // 29/2 en años no bisiestos: el 28
    if (hoy >= t - k.antes * DIA && hoy <= t + (k.dias - 1) * DIA) { anio = y; cumpleT = t; }
  }
  if (!anio) return null;
  await cuponesLib.asegurar();
  const vence = new Date(cumpleT + (k.dias - 1) * DIA).toISOString().slice(0, 10);
  let cu = (await db.query(`SELECT * FROM cupones WHERE cliente_id = $1 AND canal = 'Cumpleaños' AND codigo LIKE $2 ORDER BY id LIMIT 1`, [clienteId, 'CUMPLE' + anio + '-%'])).rows[0];
  if (!cu && soloVer) return { codigo: 'CUMPLE' + anio + '-····', tipo: k.tipo, valor: k.valor, vence, minimo: k.minimo, usado: false, hoy: hoy === cumpleT };
  if (!cu) cu = (await db.query(`INSERT INTO cupones (codigo, descripcion, tipo, valor, canal, usos, max_usos, activo, fecha_vencimiento, cliente_id, descuento_monto_minimo)
      VALUES ($1, 'Regalo de cumpleaños', $2, $3, 'Cumpleaños', 0, 1, TRUE, $4, $5, $6) RETURNING *`,
    ['CUMPLE' + anio + '-' + crypto.randomBytes(2).toString('hex').toUpperCase(), k.tipo, k.valor, vence, clienteId, k.minimo || null])).rows[0];
  return { codigo: cu.codigo, tipo: cu.tipo === '$' ? '$' : '%', valor: num(cu.valor), vence: cu.fecha_vencimiento ? new Date(cu.fecha_vencimiento).toISOString().slice(0, 10) : vence,
    minimo: num(cu.descuento_monto_minimo), usado: !!(cu.max_usos && (cu.usos || 0) >= cu.max_usos), hoy: hoy === cumpleT };
}
// En que locales se puede elegir cada muestra: donde hay tester y quedan envases
const localesMuestra = (m, o) => (o.locales || Object.keys(m.envases).map(Number)).filter(l => (m.envases[l] || 0) > 0);
// Un envase menos (o mas, si se cancela el pedido) en ese local. Devuelve si se pudo
async function moverEnvase(db, lid, delta) {
  const r = await db.query(`UPDATE tienda_config SET muestras = jsonb_set(muestras, ARRAY['envases', $1::text], to_jsonb(GREATEST(0, COALESCE((muestras->'envases'->>$1::text)::int, 0) + $2::int)))
    WHERE id = 1 AND jsonb_typeof(muestras->'envases') = 'object' AND COALESCE((muestras->'envases'->>$1::text)::int, 0) + $2::int >= 0 RETURNING id`, [String(lid), delta]);
  return r.rows.length > 0;
}
// Fecha (UTC, a las 0 h) de cada festejo en el año: el Dia de la Madre es el 3er domingo de octubre y el del Padre el 3er domingo de junio
function fechaFestejo(tema, y) {
  const tercerDomingo = (m) => { const dow = new Date(Date.UTC(y, m, 1)).getUTCDay(); return Date.UTC(y, m, 1 + ((7 - dow) % 7) + 14); };
  return { madre: tercerDomingo(9), padre: tercerDomingo(5), navidad: Date.UTC(y, 11, 24), enamorados: Date.UTC(y, 1, 14) }[tema] || null;
}
// Tema que se ve hoy (hora de Argentina) y cuantos dias faltan para la fecha
function temaRegaloHoy(r, ahora = new Date()) {
  const ar = new Date(ahora.getTime() - 3 * 3600e3);
  const hoy = Date.UTC(ar.getUTCFullYear(), ar.getUTCMonth(), ar.getUTCDate());
  const proxima = (t) => { const f = fechaFestejo(t, ar.getUTCFullYear()); return f !== null && f < hoy ? fechaFestejo(t, ar.getUTCFullYear() + 1) : f; };
  const con = (t) => { const f = proxima(t); const faltan = f === null ? null : Math.round((f - hoy) / 864e5); return { tema: t, fecha: f === null ? null : new Date(f).toISOString().slice(0, 10), faltan: faltan !== null && faltan <= 60 ? faltan : null }; };
  const general = { tema: 'general', fecha: null, faltan: null };
  if (r.tema === 'general') return general;
  // Elegida a mano: se ve hasta que pasa la fecha; despues la tienda vuelve sola a Regalos (no queda "Dia de la Madre" todo el año)
  if (r.tema !== 'auto') { const f = fechaFestejo(r.tema, ar.getUTCFullYear()), x = con(r.tema); return f !== null && f < hoy && x.faltan === null ? general : x; }
  // Automatico: las semanas antes de cada fecha
  for (const [t, dias] of [['madre', 21], ['padre', 18], ['navidad', 24], ['enamorados', 14]]) { const x = con(t); if (x.faltan !== null && x.faltan <= dias) return x; }
  return { tema: 'general', fecha: null, faltan: null };
}

// Emite en Lumiere la gift card de un pedido de gift card ya pagado (una sola vez). Entra a la caja del
// local elegido como venta de gift card, el dia que se acredito el pago. Devuelve el pedido actualizado.
async function emitirGiftCard(pedidoId) {
  const gcFactura = require('./giftCardFactura');
  await gcFactura.asegurar();
  const client = await pool.connect();
  let gcId = null;
  try {
    await client.query('BEGIN');
    const p = (await client.query('SELECT * FROM tienda_pedidos WHERE id = $1 FOR UPDATE', [pedidoId])).rows[0];
    if (!p || p.tipo !== 'giftcard' || !p.pagado || p.gc_codigo || p.estado === 'cancelado') { await client.query('ROLLBACK'); return p || null; }
    const letras = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let codigo = null;
    for (let i = 0; i < 12 && !codigo; i++) {
      const c = 'GIFT-' + Array.from(crypto.randomBytes(6), b => letras[b % letras.length]).join('');
      if (!(await client.query('SELECT 1 FROM gift_cards WHERE codigo = $1', [c])).rows.length) codigo = c;
    }
    if (!codigo) throw new Error('no se pudo generar el codigo');
    const monto = num(p.total);
    const forma = p.pago === 'mp' ? 'Mercado Pago (tienda web)' : p.pago === 'gocuotas' ? 'GoCuotas (tienda web)' : 'Transferencia (tienda web)';
    // Modalidad nueva: se factura al venderla (ver lib/giftCardFactura.js)
    const gc = (await client.query(`INSERT INTO gift_cards (codigo, monto_inicial, saldo, beneficiario_nombre, beneficiario_telefono, cliente_id, comprador_nombre, estado, local_id, mensaje, factura_al_emitir, forma_pago, diseno)
      VALUES ($1, $2, $2, $3, $4, $5, $6, 'activa', $7, $8, TRUE, $9, $10) RETURNING id`, [codigo, monto, p.gc_para || p.nombre, p.gc_para_tel || null, p.cliente_id || null, p.nombre, p.local_id || 1, p.gc_mensaje || null, forma, p.gc_diseno || null])).rows[0];
    gcId = gc.id;
    await client.query(`INSERT INTO gift_card_movimientos (gift_card_id, tipo, importe, saldo_resultante) VALUES ($1, 'emision', $2, $2)`, [gc.id, monto]);
    await client.query(`INSERT INTO movimientos_caja (concepto, tipo, importe, referencia, local_id, forma_pago, creado_en) VALUES ($1, 'I', $2, $3, $4, $5, COALESCE($6, NOW()))`,
      ['Gift Card ' + codigo + ' (tienda web)', monto, codigo, p.local_id || 1, forma, p.pagado_en]);
    const r = (await client.query(`UPDATE tienda_pedidos SET gc_codigo = $1, estado = 'entregado', vence_en = NULL, actualizado_en = NOW() WHERE id = $2 RETURNING *`, [codigo, p.id])).rows[0];
    await client.query('COMMIT');
    // La factura va aparte: si ARCA falla, la gift card ya esta emitida y la factura se reintenta
    gcFactura.facturar(gcId).catch(() => {});
    return r;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (x) {}
    console.error('[tienda] emitir gift card:', e.message);
    return null;
  } finally { client.release(); }
}
// Por si alguno quedo pagado sin emitir (se revisa al ver los pedidos)
async function emitirGiftCardsPendientes() {
  const r = await pool.query(`SELECT id FROM tienda_pedidos WHERE tipo = 'giftcard' AND pagado AND gc_codigo IS NULL AND estado <> 'cancelado' LIMIT 20`).catch(() => ({ rows: [] }));
  for (const x of r.rows) await emitirGiftCard(x.id);
  // Compras de rifa pagadas que quedaron abiertas: se cierran (los numeros ya estan confirmados)
  await pool.query(`UPDATE tienda_pedidos SET estado = 'entregado', vence_en = NULL, actualizado_en = NOW() WHERE tipo = 'rifa' AND pagado AND estado NOT IN ('entregado', 'cancelado')`).catch(() => {});
}

// Valida un codigo de descuento (tabla cupones de Lumiere) para un subtotal. db puede ser una conexion en transaccion.
// quien: { cliente_id, telefono } de quien compra (para los cupones personales y los "uno por cliente")
const CONTADO_TXT = 'pagando con transferencia, efectivo, débito o crédito en 1 cuota';
async function revisarCupon(db, codigo, subtotal, bloquear, quien, pago) {
  const cod = String(codigo || '').trim().toUpperCase().slice(0, 40);
  if (!cod) return null;
  const c = (await db.query('SELECT * FROM cupones WHERE UPPER(codigo) = $1 AND activo = TRUE' + (bloquear ? ' FOR UPDATE' : ''), [cod])).rows[0];
  if (!c) {
    const ruleta = (await db.query(`SELECT 1 FROM cupones WHERE UPPER(codigo) = $1 AND activo = FALSE AND canal = 'Ruleta tienda'`, [cod]).catch(() => ({ rows: [] }))).rows.length;
    return { error: ruleta ? 'Este cupón de la ruleta se activa cuando retirás el pedido con el que lo ganaste' : 'Ese código no existe o ya no está activo' };
  }
  const fechas = cuponesLib.fechasCupon(c);
  if (fechas) return { error: fechas };
  if (c.max_usos && (c.usos || 0) >= c.max_usos) return { error: 'Ese código ya fue usado' };
  if (c.condicion_medio_pago || c.regalo_producto_id) return { error: 'Ese código se usa en el local' };
  if (c.solo_contado && pago === 'gocuotas') return { error: 'Ese código vale ' + CONTADO_TXT + '. Elegí otra forma de pago.' };
  const deOtra = await cuponesLib.revisarClienta(db, c, quien, 'tienda');
  if (deOtra) return { error: deOtra };
  const minimo = parseFloat(c.descuento_monto_minimo) || 0;
  if (minimo && subtotal < minimo) return { error: 'Ese código es para compras desde $' + Math.round(minimo).toLocaleString('es-AR') };
  const valor = parseFloat(c.valor) || 0;
  const descuento = Math.round(Math.min(subtotal, c.tipo === '%' ? subtotal * valor / 100 : valor) * 100) / 100;
  return { codigo: c.codigo, tipo: c.tipo === '%' ? '%' : '$', valor, descuento, descripcion: c.descripcion || '', personal: cuponesLib.esPersonal(c), solo_contado: !!c.solo_contado, _cupon: c };
}

// Cada vez que el stock de un local pasa de 0 (o menos) a mas de 0, queda anotado: es lo que
// muestra el sector "Nuevamente en stock". Lo hace la base de datos (un trigger), asi cuenta
// venga el stock de donde venga (compras, ajustes, traspasos). Los movimientos propios de la
// tienda (apartar y devolver lo de un pedido) no cuentan: ver moverStock.
async function prepararReingresos() {
  await pool.query(`CREATE OR REPLACE FUNCTION tienda_marcar_reingreso() RETURNS trigger AS $f$
    DECLARE pid INT;
    BEGIN
      IF current_setting('lumiere.sin_reingreso', true) = '1' THEN RETURN NEW; END IF;
      -- Nunca frena la venta o el cambio de stock: si algo falla aca, se sigue sin anotar
      BEGIN
        IF TG_TABLE_NAME = 'producto_variantes' THEN pid := (to_jsonb(NEW) ->> 'producto_id')::int; ELSE pid := (to_jsonb(NEW) ->> 'id')::int; END IF;
        IF COALESCE(OLD.stock_rg, 0) <= 0 AND COALESCE(NEW.stock_rg, 0) > 0 THEN
          EXECUTE format('INSERT INTO %I.tienda_reingresos (producto_id, local_id) VALUES ($1, 1)', TG_TABLE_SCHEMA) USING pid;
        END IF;
        IF COALESCE(OLD.stock_ush, 0) <= 0 AND COALESCE(NEW.stock_ush, 0) > 0 THEN
          EXECUTE format('INSERT INTO %I.tienda_reingresos (producto_id, local_id) VALUES ($1, 2)', TG_TABLE_SCHEMA) USING pid;
        END IF;
      EXCEPTION WHEN OTHERS THEN
        RAISE WARNING 'tienda_marcar_reingreso: %', SQLERRM;
      END;
      RETURN NEW;
    END $f$ LANGUAGE plpgsql`);
  for (const tabla of ['productos', 'producto_variantes']) {
    const existe = (await pool.query('SELECT to_regclass($1) AS t', [tabla])).rows[0].t;
    if (!existe) continue;
    const tiene = (await pool.query(`SELECT 1 FROM pg_trigger WHERE tgname = 'tienda_reingreso' AND tgrelid = $1::regclass`, [tabla])).rows.length;
    if (!tiene) await pool.query(`CREATE TRIGGER tienda_reingreso AFTER UPDATE OF stock_rg, stock_ush ON ${tabla} FOR EACH ROW EXECUTE FUNCTION tienda_marcar_reingreso()`);
  }
}

// Video de un producto: un link (YouTube, Vimeo o un archivo .mp4) o un video subido desde Lumiere
const VIDEO_MAX_MB = 25;
// Link de un reel o publicacion de Instagram -> su codigo (instagram.com/reel/ABC123/ -> ABC123)
function reelDeLink(url) {
  const m = /instagram\.com\/(?:[A-Za-z0-9._]+\/)?(?:reel|reels|p|tv)\/([A-Za-z0-9_-]{5,40})/.exec(String(url || ''));
  return m ? m[1] : null;
}

// Link de un video de TikTok -> su numero. Los links cortos (vm.tiktok.com/...) se siguen hasta el largo.
async function tiktokDeLink(url) {
  let u = String(url || '').trim();
  const largo = (x) => { const m = /tiktok\.com\/(?:@[^/?#]+\/)?(?:video|v|embed(?:\/v2)?|player\/v1)\/(\d{8,25})/.exec(x); return m ? m[1] : null; };
  if (largo(u)) return largo(u);
  if (/^https?:\/\/(vm|vt|www)\.tiktok\.com\/(t\/)?[A-Za-z0-9]+\/?(\?.*)?$/.test(u)) {
    try {
      for (let i = 0; i < 3; i++) {
        const r = await fetch(u, { redirect: 'manual', signal: AbortSignal.timeout(8000), headers: { 'User-Agent': 'Mozilla/5.0' } });
        const loc = r.headers.get('location');
        if (!loc) break;
        u = new URL(loc, u).href;
        if (!/^https:\/\/([a-z0-9-]+\.)*tiktok\.com\//.test(u)) break;
        if (largo(u)) return largo(u);
      }
    } catch (e) {}
  }
  return null;
}

// Manda un video guardado en la base por partes (Range), para que empiece a verse sin bajarlo entero
async function servirVideo(req, res, tabla, columnaId, id) {
  const r = (await pool.query(`SELECT ${tabla === 'tienda_reels' ? 'mime' : 'tipo'} AS tipo, octet_length(datos) AS largo FROM ${tabla} WHERE ${columnaId} = $1 AND datos IS NOT NULL`, [id])).rows[0];
  if (!r) return res.status(404).end();
  const largo = parseInt(r.largo);
  let desde = 0, hasta = largo - 1, parcial = false;
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
  if (m && (m[1] || m[2])) {
    if (m[1]) { desde = parseInt(m[1]); if (m[2]) hasta = Math.min(parseInt(m[2]), largo - 1); }
    else { desde = Math.max(0, largo - parseInt(m[2])); }
    hasta = Math.min(hasta, desde + 2 * 1024 * 1024 - 1); // de a 2 MB
    if (desde >= largo || desde > hasta) return res.status(416).set('Content-Range', 'bytes */' + largo).end();
    parcial = true;
  }
  const d = (await pool.query(`SELECT substring(datos FROM $2 FOR $3) AS trozo FROM ${tabla} WHERE ${columnaId} = $1`, [id, desde + 1, hasta - desde + 1])).rows[0];
  res.status(parcial ? 206 : 200).set({
    'Content-Type': r.tipo, 'Accept-Ranges': 'bytes', 'Content-Length': String(d.trozo.length), 'Cache-Control': 'public, max-age=600',
    ...(parcial ? { 'Content-Range': 'bytes ' + desde + '-' + (desde + d.trozo.length - 1) + '/' + largo } : {}),
  }).send(d.trozo);
}

function videoDeLink(url) {
  const u = String(url || '').trim();
  if (!u) return null;
  let m = /(?:youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|embed\/|live\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/.exec(u);
  if (m) return { tipo: 'youtube', id: m[1] };
  m = /vimeo\.com\/(?:video\/)?(\d{6,12})/.exec(u);
  if (m) return { tipo: 'vimeo', id: m[1] };
  if (/^https:\/\/\S+\.(mp4|webm|mov)(\?\S*)?$/i.test(u)) return { tipo: 'archivo', url: u };
  return null;
}

const num = (x) => parseFloat(x) || 0;
const colLocal = (l) => (Number(l) === 2 ? 'stock_ush' : 'stock_rg');

// Descuento por forma de pago, en % (entre 0 y 50)
const FORMAS_PAGO = ['mp', 'gocuotas', 'transferencia', 'retiro'];
function descuentosPagoDe(c) {
  const d = (c && c.descuentos_pago) || {};
  return Object.fromEntries(FORMAS_PAGO.map(k => { const n = Number(d[k]); return [k, Number.isFinite(n) ? Math.min(50, Math.max(0, Math.round(n * 100) / 100)) : 0]; }));
}
function descuentosPagoKitsDe(c) {
  const d = (c && c.descuentos_pago_kits) || {};
  return Object.fromEntries(FORMAS_PAGO.map(k => { const n = Number(d[k]); return [k, Number.isFinite(n) ? Math.min(60, Math.max(0, Math.round(n * 100) / 100)) : 0]; }));
}
// Promociones de Lumiere (Clientes > Promociones) que valen tambien en la tienda online: las de tipo "Descuento %"
// marcadas "También en la tienda online", activas y vigentes. "Solo con este medio de pago": transferencia = pagando
// con transferencia; efectivo = paga al retirar (débito y crédito son del local: esas promos no van a la tienda).
// mercadopago: oferta solo de la tienda con Mercado Pago en 1 pago (débito o crédito sin cuotas)
const PROMO_PAGO = { transferencia: 'transferencia', efectivo: 'retiro', mercadopago: 'mp' };
const promosLista = require('./contexto').porNegocio(false);
// fecha (opcional, 'AAAA-MM-DD'): las promos de ese dia (para la vista previa del Cyber); si no, las de hoy
async function promosTienda(db = pool, fecha = null) {
  try {
    if (!promosLista.get()) {
      if (!(await pool.query(`SELECT to_regclass('promociones') AS t`)).rows[0].t) return [];
      await pool.query('ALTER TABLE promociones ADD COLUMN IF NOT EXISTS en_tienda BOOLEAN NOT NULL DEFAULT FALSE');
      promosLista.set(true);
    }
    await pool.query('ALTER TABLE promociones ADD COLUMN IF NOT EXISTS local_id INT').catch(() => {});
    await repararAdviento();
    const r = await db.query(`SELECT id, nombre, valor, aplica_a, productos_ids, categorias, medio_pago_tipo, local_id, en_tienda FROM promociones
      WHERE activo AND tipo = 'descuento' AND valor > 0
        AND (fecha_inicio IS NULL OR fecha_inicio <= COALESCE($1::date, (NOW() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date)) AND (fecha_fin IS NULL OR fecha_fin >= COALESCE($1::date, (NOW() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date))`, [/^\d{4}-\d{2}-\d{2}$/.test(String(fecha || '')) ? fecha : null]);
    const deTienda = r.rows.filter(x => x.en_tienda && (!x.medio_pago_tipo || PROMO_PAGO[x.medio_pago_tipo]));
    // Las demas ofertas del mismo evento (ej. "Cyber Monday · 20% + 3 cuotas", que es solo del local) no dan descuento en la
    // tienda pero marcan que el producto esta en oferta: asi no se le suma el descuento general por forma de pago ni un cupon.
    const evento = (n) => { const t = String(n || ''); const i = t.indexOf(' · '); return i > 0 ? t.slice(0, i) : null; };
    const eventos = new Set(deTienda.map(x => evento(x.nombre)).filter(Boolean));
    const marcas = r.rows.filter(x => !deTienda.includes(x) && (x.en_tienda || eventos.has(evento(x.nombre))));
    const fila = (x, marca) => ({
      id: x.id, nombre: x.nombre, pct: marca ? 0 : Math.min(90, Math.max(0, num(x.valor))), aplica_a: x.aplica_a || 'todo',
      productos: (x.productos_ids || []).map(Number), categorias: x.categorias || [], pago: marca ? 'solo_local' : x.medio_pago_tipo ? PROMO_PAGO[x.medio_pago_tipo] : null, local: x.local_id || null,
      ...(marca ? { solo_marca: true } : {}),
    });
    return [...deTienda.map(x => fila(x, false)), ...marcas.map(x => fila(x, true))];
  } catch (e) { console.error('[tienda] promos:', e.message); return []; }
}
// Promos "Cross-selling" (llevando X, Y con N% off; al 100% es un regalo) marcadas "También en la tienda online"
async function crossTienda(db = pool, fecha = null) {
  try {
    const r = await db.query(`SELECT id, nombre, valor, cross_producto_id, cross_producto_regalo_id, medio_pago_tipo, local_id FROM promociones
      WHERE activo AND tipo = 'cross' AND en_tienda AND valor > 0 AND cross_producto_id IS NOT NULL AND cross_producto_regalo_id IS NOT NULL
        AND (fecha_inicio IS NULL OR fecha_inicio <= COALESCE($1::date, (NOW() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date)) AND (fecha_fin IS NULL OR fecha_fin >= COALESCE($1::date, (NOW() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date))`, [/^\d{4}-\d{2}-\d{2}$/.test(String(fecha || '')) ? fecha : null]);
    return r.rows.filter(x => !x.medio_pago_tipo || PROMO_PAGO[x.medio_pago_tipo]).map(x => ({
      id: x.id, nombre: x.nombre, pct: Math.min(100, Math.max(0, num(x.valor))), disparador: Number(x.cross_producto_id), regalo: Number(x.cross_producto_regalo_id),
      pago: x.medio_pago_tipo ? PROMO_PAGO[x.medio_pago_tipo] : null, local: x.local_id || null,
    }));
  } catch (e) { return []; }
}
// Unidades del producto "regalo" que llevan la promo cross: una por cada unidad del que la dispara (si es el mismo producto, una de cada dos)
function unidadesCross(cross, lineas, pago) {
  const tot = {}; (lineas || []).forEach(l => { tot[l.producto_id] = (tot[l.producto_id] || 0) + l.cantidad; });
  const res = {}, usadas = {};
  [...(cross || [])].filter(x => !x.pago || x.pago === pago).sort((a, b) => b.pct - a.pct).forEach(x => {
    const hay = (tot[x.regalo] || 0) - (usadas[x.regalo] || 0);
    const u = Math.min(hay, x.disparador === x.regalo ? Math.floor((tot[x.regalo] || 0) / 2) : tot[x.disparador] || 0);
    if (u <= 0) return;
    usadas[x.regalo] = (usadas[x.regalo] || 0) + u;
    (res[x.regalo] = res[x.regalo] || []).push({ u, pct: x.pct, nombre: x.nombre });
  });
  return res;
}
// La mejor promo para un producto con esa forma de pago (no se suman entre si)
function promoDe(promos, prod, pago) {
  let mejor = null;
  (promos || []).forEach(p => {
    if (p.pago && p.pago !== pago) return;
    const aplica = p.aplica_a === 'todo' || (p.aplica_a === 'productos' && p.productos.includes(prod.id)) || (p.aplica_a === 'categorias' && p.categorias.includes(prod.categoria));
    if (aplica && (!mejor || p.pct > mejor.pct)) mejor = p;
  });
  return mejor;
}
// El producto tiene alguna oferta (con cualquier forma de pago, aunque sea solo del local, ej. "20% + cuotas" del Cyber)
function enOferta(promos, prod) {
  return (promos || []).some(p => p.aplica_a === 'todo' || (p.aplica_a === 'productos' && p.productos.includes(prod.id)) || (p.aplica_a === 'categorias' && p.categorias.includes(prod.categoria)));
}
// Productos con oferta (ej. los del Cyber): no se pagan con GoCuotas, salvo que alguna de sus ofertas sea justo para GoCuotas
function sinGoCuotas(promos, prod) {
  const conOferta = (promos || []).filter(p => p.aplica_a === 'todo' || (p.aplica_a === 'productos' && p.productos.includes(prod.id)) || (p.aplica_a === 'categorias' && p.categorias.includes(prod.categoria)));
  return conOferta.length > 0 && !conOferta.some(p => p.pago === 'gocuotas');
}
// Lo que suman los productos SIN oferta (base de los cupones y del regalo de amiga): no cuentan las unidades que van en
// un combo ni las de productos con alguna promo de la tienda (con cualquier forma de pago)
function baseCupon(promos, lineas, enCombos) {
  const libres = { ...(enCombos || {}) };
  let base = 0;
  (lineas || []).forEach(l => {
    const enCombo = Math.min(libres[l.producto_id] || 0, l.cantidad);
    libres[l.producto_id] = (libres[l.producto_id] || 0) - enCombo;
    const u = l.cantidad - enCombo;
    if (u <= 0) return;
    const prod = { id: l.producto_id, categoria: l.categoria };
    if (enOferta(promos, prod)) return; // (también en preventa: ahora llevan la promo, ej. el Calendario de Adviento)
    if (l.dia) return; // la oferta del día tampoco va con cupón
    base += u * l.precio;
  });
  return Math.round(base * 100) / 100;
}
// Packs: "llevá 3 de esta marca y tenés 15%". Se arman en Lumiere > Tienda online > Ofertas y combos, por marca y/o productos
function packsDe(c) {
  return (Array.isArray(c && c.packs) ? c.packs : []).map(p => ({
    id: String((p && p.id) || '').replace(/[^a-z0-9]/gi, '').slice(0, 20) || crypto.randomBytes(4).toString('hex'),
    nombre: String((p && p.nombre) || '').trim().slice(0, 60), activo: p && p.activo !== false,
    marcas: [...new Set((Array.isArray(p && p.marcas) ? p.marcas : []).map(m => String(m || '').trim().slice(0, 80)).filter(Boolean))].slice(0, 20),
    productos: [...new Set((Array.isArray(p && p.productos) ? p.productos : []).map(Number).filter(n => Number.isInteger(n) && n > 0))].slice(0, 200),
    cantidad: Math.max(2, Math.min(20, parseInt(p && p.cantidad) || 3)), pct: Math.max(1, Math.min(70, num(p && p.pct) || 10)),
  })).filter(p => p.nombre && (p.marcas.length || p.productos.length)).slice(0, 20);
}
// Promos "4x3" (Lumiere › Black Friday) marcadas para la tienda: van como packs donde los más baratos salen gratis
async function packsPromos(db = pool) {
  try {
    const r = await db.query(`SELECT id, nombre, productos_ids, nx, ny FROM promociones
      WHERE activo AND tipo = 'nxm' AND en_tienda AND nx > ny AND ny > 0 AND aplica_a = 'productos'
        AND (fecha_inicio IS NULL OR fecha_inicio <= (NOW() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date)
        AND (fecha_fin IS NULL OR fecha_fin >= (NOW() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date)`);
    return r.rows.filter(x => (x.productos_ids || []).length).map(x => {
      const t = String(x.nombre || ''), i = t.indexOf(' · ');
      return { id: 'nxm' + x.id, nombre: (i > 0 ? t.slice(i + 3) : t).slice(0, 60) || x.nx + 'x' + x.ny, activo: true, marcas: [], productos: (x.productos_ids || []).map(Number),
        cantidad: Math.min(20, parseInt(x.nx)), paga: parseInt(x.ny), tipo: 'nxm', pct: 0 };
    });
  } catch (e) { return []; }
}
const enPack = (pk, l) => pk.productos.includes(Number(l.producto_id)) || (!!l.marca && pk.marcas.some(m => m.toLowerCase() === String(l.marca).trim().toLowerCase()));
// Descuento de promos de un pedido (sin lo que ya entro en un combo). Lo que no tiene promo
// puede entrar en un pack (el de mayor % primero; cada producto en uno solo). Tampoco se suman al descuento por forma de pago.
function descuentoPromos(promos, lineas, enCombos, pago, packs, cross) {
  const libres = { ...(enCombos || {}) };
  let descuento = 0, monto = 0; const usadas = new Set(), resto = [];
  const cr = unidadesCross(cross, lineas, pago);
  lineas.forEach(l => {
    const enCombo = Math.min(libres[l.producto_id] || 0, l.cantidad);
    libres[l.producto_id] = (libres[l.producto_id] || 0) - enCombo;
    let u = l.cantidad - enCombo;
    // Cross-selling (ej. llevando la Gua Sha, el Mini Serum gratis): esas unidades llevan su % y no otra promo
    (cr[l.producto_id] || []).forEach(x => { const k = Math.min(u, x.u); if (k <= 0) return; x.u -= k; u -= k; monto += k * l.precio; descuento += k * l.precio * x.pct / 100; usadas.add(x.nombre); });
    if (u <= 0) return;
    const prod = { id: l.producto_id, categoria: l.categoria };
    const pr = promoDe(promos, prod, pago);
    // Un producto en preventa lleva su promo (ej. el día del Calendario de Adviento, igual que en la caja); sin promo sigue como antes
    if (l.preventa && !pr) return;
    // En oferta pero sin descuento para esta forma de pago: no lleva el descuento general (ni entra en un pack)
    if (!pr) { if (enOferta(promos, prod)) monto += u * l.precio; else resto.push({ l, u }); return; }
    monto += u * l.precio; descuento += u * l.precio * pr.pct / 100; usadas.add(pr.nombre);
  });
  const tomadas = new Set();
  (packs || []).filter(pk => pk.activo).sort((a, b) => (b.tipo === 'nxm') - (a.tipo === 'nxm') || b.pct - a.pct).forEach(pk => {
    const its = resto.filter(x => !tomadas.has(x) && enPack(pk, x.l));
    const unid = its.reduce((t, x) => t + x.u, 0);
    if (unid < pk.cantidad) return;
    if (pk.tipo === 'nxm') {
      // 4x3: de cada 4, el más barato gratis
      const gratis = Math.floor(unid / pk.cantidad) * (pk.cantidad - pk.paga);
      const precios = its.flatMap(x => Array(x.u).fill(x.l.precio)).sort((a, b) => a - b);
      its.forEach(x => { tomadas.add(x); monto += x.u * x.l.precio; });
      descuento += precios.slice(0, gratis).reduce((t, v) => t + v, 0);
    } else its.forEach(x => { tomadas.add(x); monto += x.u * x.l.precio; descuento += x.u * x.l.precio * pk.pct / 100; });
    usadas.add(pk.nombre);
  });
  return { descuento: Math.round(descuento), monto, nombres: [...usadas] };
}
// Descuento por la forma de pago: los kits/combos del pedido llevan su porcentaje (si se configuro) y el resto el general.
// base = productos menos combos, cupon y amiga; montoKits = lo que suman los combos armados (a su precio de combo).
// Los combos no llevan el descuento general: solo su propio % de kits (si se configuro).
function descuentoPagoTotal(c, pago, base, montoKits) {
  const pct = descuentosPagoDe(c)[pago] || 0, pctK = descuentosPagoKitsDe(c)[pago] || 0;
  const enKits = Math.max(0, Math.min(base, montoKits || 0)), resto = Math.max(0, base - enKits);
  return { descuento: Math.round(enKits * pctK / 100 + resto * pct / 100), pct, pctKits: enKits > 0 ? pctK : 0 };
}

// Puntos por reseña (si no se configuro: prendido, 200 puntos y 100 mas con foto)
function puntosResenaDe(c) {
  const r = (c && c.resenas_puntos) || {};
  const ent = (x, d) => { const n = parseInt(x); return Number.isFinite(n) && n >= 0 ? Math.min(n, 100000) : d; };
  return { activo: r.activo !== false, puntos: ent(r.puntos, 200), extra_foto: ent(r.extra_foto, 100) };
}

async function leerConfig(db = pool) {
  await asegurar();
  const c = (await db.query('SELECT * FROM tienda_config WHERE id = 1')).rows[0];
  // Cada zona de envio sale del local de su ciudad (las zonas viejas, sin ciudad, del local de envio)
  const zonas = (c.envio_zonas || []).map(z => ({ ...z, local: Number(z.local || c.envio_local) === 2 ? 2 : 1 }));
  return { ...c, envio_zonas: zonas, envio_gratis_desde: c.envio_gratis_desde === null ? null : num(c.envio_gratis_desde) };
}

// Mueve stock de los items de un pedido: signo -1 aparta (descuenta), +1 devuelve
async function moverStock(db, pedido, signo) {
  const col = colLocal(pedido.local_id);
  // Apartar o devolver lo de un pedido no es "volvio a entrar stock" (db siempre esta en una transaccion)
  await db.query(`SELECT set_config('lumiere.sin_reingreso', '1', true)`);
  // Los items en preventa no tocan el stock: van sobre lo reservado de lo que viene en camino (ver reservarPreventa)
  const items = (await db.query('SELECT * FROM tienda_pedido_items WHERE pedido_id = $1 AND NOT preventa', [pedido.id])).rows;
  for (const it of items) {
    const delta = signo * it.cantidad;
    if (it.variante_id) {
      await db.query(`UPDATE producto_variantes SET ${col} = COALESCE(${col}, 0) + $1 WHERE id = $2`, [delta, it.variante_id]);
    } else {
      await db.query(`UPDATE productos SET ${col} = COALESCE(${col}, 0) + $1, stock = COALESCE(stock_rg, 0) + COALESCE(stock_ush, 0) + $1 WHERE id = $2`, [delta, it.producto_id]);
    }
  }
}

// Preventa: suma (+1) o libera (-1) lo reservado sobre lo que viene en camino, para los items en preventa
async function reservarPreventa(db, pedido, signo) {
  const col = Number(pedido.local_id) === 2 ? 'reservado_ush' : 'reservado_rg';
  const items = (await db.query('SELECT producto_id, cantidad FROM tienda_pedido_items WHERE pedido_id = $1 AND preventa', [pedido.id])).rows;
  for (const it of items) await db.query(`UPDATE productos SET ${col} = GREATEST(COALESCE(${col}, 0) + $1, 0) WHERE id = $2`, [signo * it.cantidad, it.producto_id]);
  return items.length;
}
const PREVENTA_DEFECTO = { activo: false, titulo: 'Próximos a ingresar', incluir_no_publicados: true };
function preventaDe(c) {
  const p = (c && c.preventa) || {};
  return { activo: !!p.activo, titulo: String(p.titulo || '').trim().slice(0, 40) || PREVENTA_DEFECTO.titulo, incluir_no_publicados: p.incluir_no_publicados !== false };
}
// Disponible en un local: para vender ya (stock menos lo reservado por preventas, como en la caja)
// y en preventa (lo que viene en camino y nadie reservo todavia)
function disponibles(p, local) {
  const u = Number(local) === 2;
  const stock = parseInt(u ? p.stock_ush : p.stock_rg) || 0, transito = parseInt(u ? p.transito_ush : p.transito_rg) || 0, reservado = parseInt(u ? p.reservado_ush : p.reservado_rg) || 0;
  return { ya: Math.max(0, stock - reservado), preventa: Math.max(0, Math.min(transito, stock + transito - reservado)) };
}

// Cancela un pedido (y devuelve el stock si estaba apartado)
async function cancelar(id, motivo) {
  await cuponesLib.asegurar();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const p = (await client.query('SELECT * FROM tienda_pedidos WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!p || ['entregado', 'cancelado'].includes(p.estado)) { await client.query('ROLLBACK'); return false; }
    if (p.stock_apartado) await moverStock(client, p, +1);
    await reservarPreventa(client, p, -1);
    // El envase de la muestra gratis vuelve al local
    if (p.muestra && p.estado !== 'en_caja') await moverEnvase(client, p.local_id, +1);
    // El codigo de descuento vuelve a quedar disponible
    if (p.cupon && p.estado !== 'en_caja') {
      await client.query('UPDATE cupones SET usos = GREATEST(COALESCE(usos, 0) - 1, 0) WHERE codigo = $1 OR codigo = ANY($2::text[])', [p.cupon, p.cupones_extra || []]);
      await cuponesLib.liberarPedido(client, p.id);
    }
    // Lo que se pago con gift card vuelve a su saldo
    if (num(p.gc_usado_monto) > 0 && p.gc_usado_id && p.estado !== 'en_caja') {
      const g = (await client.query('UPDATE gift_cards SET saldo = saldo + $1, estado = \'activa\' WHERE id = $2 RETURNING saldo', [num(p.gc_usado_monto), p.gc_usado_id])).rows[0];
      if (g) await client.query(`INSERT INTO gift_card_movimientos (gift_card_id, tipo, importe, saldo_resultante) VALUES ($1, 'reintegro', $2, $3)`, [p.gc_usado_id, num(p.gc_usado_monto), g.saldo]);
    }
    await client.query(`UPDATE tienda_pedidos SET estado = 'cancelado', stock_apartado = FALSE, motivo = $1, actualizado_en = NOW() WHERE id = $2`, [motivo || null, id]);
    // El regalo de Halloween vuelve a quedar para la próxima compra
    if (p.hw_regalo) await client.query('UPDATE tienda_halloween SET pedido_id = NULL WHERE pedido_id = $1', [id]);
    await client.query('COMMIT');
    return true;
  } catch (e) { try { await client.query('ROLLBACK'); } catch (x) {} throw e; } finally { client.release(); }
}

// Los pedidos sin pagar que pasaron su plazo se cancelan solos (se revisa en cada consulta)
// Mercado Pago: si el cliente pago pero cerro la pagina antes de volver a la tienda, el pago no se
// enteraba nunca (y el pedido se cancelaba por "vencido"). Aca se le pregunta a Mercado Pago.
// Como mucho una consulta por pedido por minuto (salvo forzar).
const consultasMP = new Map();
async function revisarPagoMP(p, forzar) {
  // Tambien los que se cancelaron solos por "vencidos" en los ultimos dias: si pagaron igual, hay que avisar
  const cancelado = p && p.estado === 'cancelado' && p.motivo === 'Venció sin pagar';
  if (!p || p.pago !== 'mp' || p.pagado || (p.estado !== 'pendiente_pago' && !cancelado)) return p;
  const k = schemaActual() + ':' + p.id;
  if (!forzar && Date.now() - (consultasMP.get(k) || 0) < 60000) return p;
  consultasMP.set(k, Date.now());
  try {
    const { ayudaMP } = require('../routes/mercadopago'); // aca adentro: evita la referencia circular
    await ayudaMP.asegurar();
    const tok = await ayudaMP.token();
    if (!tok) return p;
    const r = await ayudaMP.mp(tok, 'GET', '/v1/payments/search?sort=date_created&criteria=desc&external_reference=' + encodeURIComponent('tienda-' + p.codigo));
    const ok = ((r && r.results) || []).find(x => x.status === 'approved' && Math.abs(num(x.transaction_amount) - num(p.total)) < 0.01);
    if (!ok) {
      // Intento rechazado (tarjeta sin fondos, el banco no lo autorizo...): queda anotado para la pestaña "Pagos rechazados"
      const rech = ((r && r.results) || []).find(x => ['rejected', 'cancelled'].includes(x.status));
      if (rech && !p.pago_rechazo) return (await pool.query(`UPDATE tienda_pedidos SET pago_rechazo = $1, pago_rechazo_en = NOW() WHERE id = $2 AND NOT pagado RETURNING *`,
        ['mp:' + String(rech.status_detail || rech.status).slice(0, 60), p.id])).rows[0] || p;
      return p;
    }
    const pagadoEn = ok.date_approved ? new Date(ok.date_approved) : new Date();
    if (cancelado) return (await pool.query(`UPDATE tienda_pedidos SET pagado = TRUE, pagado_en = COALESCE(pagado_en, $3), pago_ref = $1,
      motivo = 'Pagó por Mercado Pago después de cancelarse: devolvele la plata o registrá la venta', revisado_en = NULL, revisado_por = NULL, actualizado_en = NOW() WHERE id = $2 AND estado = 'cancelado' RETURNING *`,
      [String(ok.id), p.id, isNaN(pagadoEn) ? new Date() : pagadoEn])).rows[0] || p;
    const pagado = (await pool.query(`UPDATE tienda_pedidos SET pagado = TRUE, pagado_en = COALESCE(pagado_en, $3), pago_ref = $1, estado = 'confirmado', vence_en = NULL, actualizado_en = NOW()
      WHERE id = $2 AND estado = 'pendiente_pago' RETURNING *`, [String(ok.id), p.id, isNaN(pagadoEn) ? new Date() : pagadoEn])).rows[0] || p;
    if (pagado.tipo === 'rifa') { await require('./rifas').alPagar(pagado.id); return pagado; }
    return pagado.tipo === 'giftcard' ? (await emitirGiftCard(pagado.id)) || pagado : pagado;
  } catch (e) { return p; } // sin respuesta de Mercado Pago: se vuelve a preguntar despues
}

// Horas para pagar online (Mercado Pago / GoCuotas) antes de que venza el pedido
const horasPagoOnline = (c) => Math.min(168, Math.max(1, parseInt(c && c.horas_pago_online) || 24));
async function vencerPendientes() {
  await asegurar();
  // Sin pagar (transferencia / Mercado Pago) o "paga al retirar" que no vino a buscarlo a tiempo
  const r = await pool.query(`SELECT * FROM tienda_pedidos WHERE vence_en IS NOT NULL AND vence_en < NOW()
    AND (estado = 'pendiente_pago' OR (pago = 'retiro' AND estado IN ('confirmado', 'preparado'))) LIMIT 50`);
  for (const x of r.rows) { try {
    // Antes de cancelar uno de Mercado Pago, se confirma que de verdad no pago
    if (x.pago === 'mp' && x.estado === 'pendiente_pago' && (await revisarPagoMP(x, true)).pagado) continue; await cancelar(x.id, x.pago === 'retiro' && x.estado !== 'pendiente_pago' ? 'No lo retiró a tiempo' : 'Venció sin pagar'); } catch (e) { console.error('[tienda] vencer:', e.message); } }
}

// Slug -> negocio (para la tienda publica)
async function negocioDeSlug(slug) {
  await asegurarCentral();
  const r = await negocios.baseQuery(`SELECT negocio_id FROM ${C}.tiendas WHERE slug = $1`, [String(slug || '').toLowerCase()]);
  if (!r.rows.length) return null;
  return negocios.negocioPorId(r.rows[0].negocio_id);
}
// Direccion (slug) que ya tiene reservada un negocio, o null (la usan la tienda y la pagina de reservas de canchas)
async function slugDeNegocio(negocioId) {
  await asegurarCentral();
  const r = await negocios.baseQuery(`SELECT slug FROM ${C}.tiendas WHERE negocio_id = $1 LIMIT 1`, [negocioId]);
  return r.rows.length ? r.rows[0].slug : null;
}
async function guardarSlug(slug, negocioId) {
  await asegurarCentral();
  const otro = await negocios.baseQuery(`SELECT negocio_id FROM ${C}.tiendas WHERE slug = $1`, [slug]);
  if (otro.rows.length && Number(otro.rows[0].negocio_id) !== Number(negocioId)) return false;
  // Se actualiza la fila del negocio (asi no se pierde su dominio propio)
  const r = await negocios.baseQuery(`UPDATE ${C}.tiendas SET slug = $1 WHERE negocio_id = $2`, [slug, negocioId]);
  if (!r.rowCount) await negocios.baseQuery(`INSERT INTO ${C}.tiendas (slug, negocio_id) VALUES ($1, $2)`, [slug, negocioId]);
  dominiosCache = null;
  return true;
}

const FOTOS_EXTRA_MAX = 8;
// "https://www.GirasolesBeauty.com.ar/algo" -> "girasolesbeauty.com.ar" (sin www); null si no es un dominio valido
function limpiarDominio(x) {
  const d = String(x || '').trim().toLowerCase().replace(/^https?:\/\//, '').split(/[/?#:]/)[0].replace(/^www\./, '').replace(/\.$/, '');
  return /^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/.test(d) ? d : null;
}
async function guardarDominio(negocioId, dominio) {
  await asegurarCentral();
  if (dominio) {
    const otro = await negocios.baseQuery(`SELECT negocio_id FROM ${C}.tiendas WHERE dominio = $1`, [dominio]);
    if (otro.rows.length && Number(otro.rows[0].negocio_id) !== Number(negocioId)) return false;
  }
  await negocios.baseQuery(`UPDATE ${C}.tiendas SET dominio = $1 WHERE negocio_id = $2`, [dominio || null, negocioId]);
  dominiosCache = null;
  return true;
}
async function dominioDe(negocioId) {
  await asegurarCentral();
  const r = await negocios.baseQuery(`SELECT dominio FROM ${C}.tiendas WHERE negocio_id = $1`, [negocioId]);
  return r.rows[0] ? r.rows[0].dominio : null;
}
// Todos los dominios propios (para saber que tienda mostrar y para permitirlos en el servidor). Se refresca cada 5 minutos.
let dominiosCache = null;
async function dominios() {
  if (dominiosCache && Date.now() - dominiosCache.t < 5 * 60 * 1000) return dominiosCache.m;
  await asegurarCentral();
  const r = await negocios.baseQuery(`SELECT slug, dominio FROM ${C}.tiendas WHERE dominio IS NOT NULL`);
  const m = new Map(r.rows.map(x => [x.dominio, x.slug]));
  dominiosCache = { t: Date.now(), m };
  return m;
}

// Segmentos elegidos a mano: { linea: [...], tipo: [...], piel: [...], necesidad: [...], cabello: [...], aroma: [...] }. Un grupo que no esta = automatico.
// null = todo automatico.
function limpiarEtiquetas(e) {
  if (!e || typeof e !== 'object' || Array.isArray(e)) return null;
  const r = {};
  for (const k of ['tipo', 'piel', 'necesidad', 'ingrediente', 'cabello', 'aroma', 'linea']) {
    if (!Array.isArray(e[k])) continue;
    r[k] = [...new Set(e[k].map(x => String(x)).filter(x => /^[a-z]{2,20}$/.test(x)))].slice(0, 15);
  }
  return Object.keys(r).length ? r : null;
}

// Link lindo de cada producto: "Limpiador Facial Espumoso" -> "limpiador-facial-espumoso".
// Si dos productos publicados se llaman igual, se le suma el numero ("...-503"). La tienda arma
// los links con la misma regla (twSlug en App.jsx).
function slugProducto(nombre) {
  const s = String(nombre || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80).replace(/-+$/, '');
  return s || 'producto';
}
function slugsProductos(lista) {
  const cuenta = new Map();
  lista.forEach(p => { const b = slugProducto(p.nombre); cuenta.set(b, (cuenta.get(b) || 0) + 1); });
  return new Map(lista.map(p => { const b = slugProducto(p.nombre); return [p.id, cuenta.get(b) > 1 ? b + '-' + p.id : b]; }));
}

// ---- Ruleta de premios ----
// Al terminar una compra que supera el minimo, el cliente gira una vez. El premio lo elige el servidor
// (segun las chances de cada porcion). Los cupones ganados nacen apagados y se activan al entregar el
// pedido: si lo cancela, el premio no vale.
const RULETA_DEFECTO = {
  activo: false, minimo: 100000,
  premios: [
    { id: 'regalo', texto: 'REGALO', tipo: 'regalo', valor: 0, chance: 5 },
    { id: 'nada1', texto: 'Seguí participando', tipo: 'nada', valor: 0, chance: 22 },
    { id: 'off10', texto: '10% OFF', tipo: 'cupon', valor: 10, chance: 10 },
    { id: 'nada2', texto: 'Seguí participando', tipo: 'nada', valor: 0, chance: 22 },
    { id: 'off5', texto: '5% OFF', tipo: 'cupon', valor: 5, chance: 20 },
    { id: 'nada3', texto: 'Seguí participando', tipo: 'nada', valor: 0, chance: 20 },
    // sale en promedio 1 de cada 100 giros (2% de chance + nunca dos veces en 50 giros)
    { id: 'mega', texto: 'MEGA REGALO', tipo: 'regalo', valor: 0, chance: 2, cada: 50 },
  ],
};
function limpiarRuleta(r) {
  const b = r && typeof r === 'object' ? r : {};
  const vistos = new Set();
  const premios = (Array.isArray(b.premios) ? b.premios : []).slice(0, 12).map((x, i) => {
    const tipo = ['regalo', 'cupon', 'nada'].includes(x && x.tipo) ? x.tipo : 'nada';
    let id = /^[a-z0-9]{1,16}$/.test(String(x && x.id || '')) ? String(x.id) : 'p' + i;
    while (vistos.has(id)) id = id + 'x';
    vistos.add(id);
    return {
      id, tipo,
      texto: String(x && x.texto || '').trim().slice(0, 24) || (tipo === 'nada' ? 'Seguí participando' : tipo === 'regalo' ? 'REGALO' : 'Descuento'),
      valor: tipo === 'cupon' ? Math.min(90, Math.max(1, Math.round(num(x.valor)) || 5)) : 0,
      chance: Math.min(1000, Math.max(0, Math.round(num(x.chance)))),
      // tope opcional: como maximo 1 cada "cada" giros (ej: MEGA REGALO 1 cada 100). 0 = sin tope
      cada: Math.min(100000, Math.max(0, Math.round(num(x.cada)) || 0)),
    };
  });
  return { activo: !!b.activo, minimo: Math.max(1, Math.round(num(b.minimo)) || RULETA_DEFECTO.minimo), aviso_carrito: !!b.aviso_carrito, premios };
}
const ruletaDe = (c) => { const r = c && c.ruleta; return r && Array.isArray(r.premios) && r.premios.length >= 2 ? limpiarRuleta(r) : { ...RULETA_DEFECTO, activo: !!(r && r.activo) }; };
// bloqueados: ids que ya llegaron a su tope (no pueden salir en este giro)
function elegirPremio(todos, bloqueados = []) {
  const premios = todos.map(p => bloqueados.includes(p.id) ? { ...p, chance: 0 } : p);
  const total = premios.reduce((t, p) => t + p.chance, 0);
  if (total <= 0) return premios.find(p => p.tipo === 'nada') || premios[0];
  let n = crypto.randomInt(total);
  for (const p of premios) { if (n < p.chance) return p; n -= p.chance; }
  return premios[premios.length - 1];
}

module.exports = { amigoDe, repararAdviento, advientoTieneRegalo, packsPromos, advientoAmpliar, GC_DISENOS, diaValeCon, pctPagoCombos, claveCombo, ayudaPagoDe, msAR, advientoDe, advientoHoy, advientoFalta, sincronizarAdviento, halloweenDe, halloweenVigente, HALLOWEEN_PREMIOS, cyberDe, cyberVigente, legalesDe, puntosDiaDe, multPuntosHoy, premiarPuntosDia, comboVigente, diagnosticoDe, horariosDiagnostico, horasPagoOnline, packsDe, expressDe, expressAbierto, listoExpress, cumpleDe, regaloCumple, muestrasDe, localesMuestra, moverEnvase, videoRutina, rutinasDe, referidosDe, codigoAmiga, amigaParaUsar, premiarReferida, ofertasDe, ofertaDiaActiva, descuentoCombos, firmaRegalo, firmaRegaloOk, regalosDe, linksDe, temaRegaloHoy, emitirGiftCard, emitirGiftCardsPendientes, descuentosPagoDe, descuentosPagoKitsDe, descuentoPagoTotal, promosTienda, crossTienda, unidadesCross, promoDe, enOferta, sinGoCuotas, descuentoPromos, baseCupon, puntosResenaDe, revisarPagoMP, reservarPreventa, preventaDe, disponibles, ruletaDe, limpiarRuleta, elegirPremio, RULETA_DEFECTO, slugProducto, slugsProductos, limpiarEtiquetas, limpiarDominio, guardarDominio, dominioDe, dominios, revisarCupon, tiktokDeLink, reelDeLink, servirVideo, FOTOS_EXTRA_MAX, VIDEO_MAX_MB, videoDeLink, asegurar, leerConfig, moverStock, cancelar, vencerPendientes, negocioDeSlug, guardarSlug, slugDeNegocio, colLocal, num };
